import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { ActivityToolCall } from "@checkfu/sdk/Api"
import { MAX_ACTIVITY_DAYS, MAX_ACTIVITY_INPUT_LENGTH } from "@checkfu/sdk/Limits"
import { AgentId, SessionId, truncateText } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import type { SessionEventPage } from "../Session/SessionStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantRunIndexRow } from "../Tenant/TenantRunIndex.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { serializeStoredEventRow } from "./SessionsHandlers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

type Query = HttpApiEndpoint.Request<typeof CheckfuApi.groups.activity.endpoints.list>["query"]
const encodeCall = Schema.encodeSync(Schema.fromJsonString(ActivityToolCall))

const DAY_MS = 86_400_000
const RUNS_PER_PAGE = 50
const EVENTS_PER_READ = 200

const CALLS: ReadonlyArray<string> = [
	"agent.tool_use",
	"agent.mcp_tool_use",
	"agent.custom_tool_use",
]
const CALL_EVENTS = [
	...CALLS,
	"agent.tool_result",
	"agent.mcp_tool_result",
	"user.custom_tool_result",
	"user.tool_confirmation",
]

// The event position resumes a read. The call count survives deletion of the session between pages.
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const RunPosition = [Count, ":", Count, ":", Schema.NonEmptyString] as const
const PageCursor = Schema.TemplateLiteralParser([...RunPosition, ":", Count])
const decodePageCursor = Schema.decodeUnknownOption(
	Schema.Union([PageCursor, Schema.TemplateLiteralParser(RunPosition)]),
)
const encodePageCursor = Schema.encodeSync(PageCursor)

export const ActivityLive = HttpApiBuilder.group(CheckfuApi, "activity", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient

		/** Up to `room` of a run's calls after a position, and the position to go on from when it has more. */
		const callsOf = (
			run: TenantRunIndexRow,
			withInputs: boolean,
			position: number,
			seen: number,
			room: number,
		) =>
			Effect.gen(function* () {
				const sessionId = SessionId.make(run.session_id)
				const session = sessions.forSession(sessionId)
				const record = yield* session.getRun(run.turn)
				const calls = new Map<string, ActivityToolCall>()
				if (record === null || record.firstSeq === null) {
					const remaining = Math.max(0, run.tool_calls - seen)
					const unreadable = Math.min(room, remaining)
					return {
						calls: [],
						unreadable,
						more: unreadable < remaining ? { position, seen: seen + unreadable } : null,
					}
				}
				const lastSeq = record.lastSeq ?? record.firstSeq
				let unreadable = 0
				let taken = position
				let more = false
				let readPastFull = false
				let afterSeq: number | null = Math.max(position, record.firstSeq - 1)
				while (afterSeq !== null && afterSeq < lastSeq) {
					if (calls.size + unreadable >= room) {
						// One more read finds the answers and results of the last calls taken.
						if (readPastFull) {
							more = true
							break
						}
						readPastFull = true
					}
					const page: SessionEventPage = yield* session.listEvents({
						afterSeq,
						limit: EVENTS_PER_READ,
						types: CALL_EVENTS,
					})
					for (const row of page.data) {
						if (row.turn !== run.turn) {
							continue
						}
						const event = serializeStoredEventRow(sessionId, row)
						if (CALLS.includes(row.type)) {
							if (calls.size + unreadable >= room) {
								more = true
								continue
							}
							taken = row.seq
							if (event.type !== row.type) {
								unreadable += 1
								continue
							}
						}
						if (
							event.type === "agent.tool_use" ||
							event.type === "agent.mcp_tool_use" ||
							event.type === "agent.custom_tool_use"
						) {
							const mcp = event.type === "agent.mcp_tool_use" ? event : undefined
							calls.set(event.id, {
								type: "tool_call",
								id: event.id,
								created_at: event.created_at,
								agent_id: AgentId.make(run.agent_id),
								agent_version: run.agent_version,
								session_id: sessionId,
								run_id: run.id,
								actor: run.actor,
								name: event.name,
								mcp_server_name: mcp?.mcp_server_name ?? null,
								permission: mcp?.evaluated_permission ?? null,
								permission_source: mcp?.permission_source ?? null,
								approved: null,
								approved_by: null,
								is_error: null,
								...(withInputs
									? { input: truncateText(JSON.stringify(event.input), MAX_ACTIVITY_INPUT_LENGTH) }
									: {}),
							})
						} else if (event.type === "user.tool_confirmation") {
							const call = calls.get(event.tool_use_id)
							if (call !== undefined) {
								calls.set(event.tool_use_id, {
									...call,
									approved: event.result === "allow",
									approved_by: event.actor ?? null,
								})
							}
						} else if (
							event.type === "agent.tool_result" ||
							event.type === "agent.mcp_tool_result" ||
							event.type === "user.custom_tool_result"
						) {
							const id =
								event.type === "user.custom_tool_result"
									? event.custom_tool_use_id
									: event.tool_use_id
							const call = calls.get(id)
							if (call !== undefined) {
								calls.set(id, { ...call, is_error: event.is_error === true })
							}
						}
					}
					afterSeq = page.nextAfterSeq
				}
				return {
					calls: [...calls.values()],
					unreadable,
					more: more ? { position: taken, seen: seen + calls.size + unreadable } : null,
				}
			})

		const readPage = (query: Query, operation: "list" | "export") =>
			handled(
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const after =
						query.page === undefined ? null : Option.getOrUndefined(decodePageCursor(query.page))
					if (after === undefined) {
						return yield* reject(400, "Use the next_page of an earlier answer as page.")
					}
					const until = query.to ?? (yield* DateTime.now)
					const since = query.from ?? DateTime.subtract(until, { days: MAX_ACTIVITY_DAYS })
					const from = DateTime.toEpochMillis(since)
					const to = DateTime.toEpochMillis(until)
					if (from > to) {
						return yield* reject(400, "from must not be after to.")
					}
					if (to - from > MAX_ACTIVITY_DAYS * DAY_MS) {
						return yield* reject(400, `to must be at most ${MAX_ACTIVITY_DAYS} days after from.`)
					}
					const scope = {
						...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
						...(query.session_id === undefined ? {} : { session_id: query.session_id }),
						...(query.actor === undefined ? {} : { actor: query.actor }),
					}
					const withInputs = query.include === "inputs"
					const limit = query.limit ?? 50
					const [endedAt, , position, , runId, , seen = 0] = after ?? [0, ":", 0, ":", ""]
					const runs = yield* tenants.forTenant(workspaceId).listRunIndex(
						{
							workspace_id: workspaceId,
							...scope,
							finished_after_ms: from,
							finished_before_ms: to,
						},
						// "!" sorts before every character of an ID, so a run with calls left is the first one read.
						after === null
							? null
							: { finished_at: endedAt, id: position === 0 && seen === 0 ? runId : `${runId}!` },
						RUNS_PER_PAGE,
					)
					if (withInputs || operation === "export") {
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: operation === "export" ? "activity.exported" : "activity.listed",
							resource_id: workspaceId,
							detail: {
								from: DateTime.formatIso(since),
								to: DateTime.formatIso(until),
								...scope,
								inputs: withInputs,
								...(query.page === undefined ? {} : { page: query.page }),
							},
						})
					}
					const data: Array<ActivityToolCall> = []
					let unreadable = 0
					const done = { position: 0, seen: 0 }
					let next = runs.next === null ? null : { ...runs.next, ...done }
					for (const run of runs.data) {
						if (run.tool_calls === 0) {
							continue
						}
						const listed = yield* callsOf(
							run,
							withInputs,
							run.id === runId ? position : 0,
							run.id === runId ? seen : 0,
							limit - data.length - unreadable,
						)
						data.push(...listed.calls)
						unreadable += listed.unreadable
						if (
							listed.more !== null ||
							(data.length + unreadable >= limit && run !== runs.data.at(-1))
						) {
							next = { finished_at: run.finished_at, id: run.id, ...(listed.more ?? done) }
							break
						}
					}
					return {
						data,
						unreadable_calls: unreadable,
						next_page:
							next === null
								? null
								: encodePageCursor([
										next.finished_at,
										":",
										next.position,
										":",
										next.id,
										":",
										next.seen,
									]),
					}
				}),
			)
		return handlers
			.handle("list", ({ query }) => readPage(query, "list"))
			.handle("export", ({ query }) =>
				Effect.map(readPage(query, "export"), (page) =>
					HttpServerResponse.text(page.data.map((call) => encodeCall(call) + "\n").join(""), {
						contentType: "application/x-ndjson",
						headers: {
							"cache-control": "no-store",
							"checkfu-unreadable-calls": String(page.unreadable_calls),
							...(page.next_page === null ? {} : { "checkfu-next-page": page.next_page }),
						},
					}),
				),
			)
	}),
)
