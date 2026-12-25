import type { ActivityToolCall } from "@checkfu/sdk/Api"
import { MAX_ACTIVITY_DAYS, MAX_ACTIVITY_INPUT_LENGTH } from "@checkfu/sdk/Limits"
import { AgentId, SessionId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import type { SessionEventPage } from "../Session/SessionStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantRunIndexRow } from "../Tenant/TenantRunIndex.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { decodeCursor, pageToken } from "./RunsHandlers.ts"
import { serializeStoredEventRow } from "./SessionsHandlers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const DAY_MS = 86_400_000
const RUNS_PER_PAGE = 50
/** A page ends after the run that reaches this many calls; a run is never split. */
const CALLS_PER_PAGE = 1000
const EVENTS_PER_READ = 200

const CALL_EVENTS = [
	"agent.tool_use",
	"agent.mcp_tool_use",
	"agent.custom_tool_use",
	"agent.tool_result",
	"agent.mcp_tool_result",
	"user.custom_tool_result",
	"user.tool_confirmation",
]

export const ActivityLive = HttpApiBuilder.group(CheckfuApi, "activity", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient

		const callsOf = (run: TenantRunIndexRow, withInputs: boolean) =>
			Effect.gen(function* () {
				const sessionId = SessionId.make(run.session_id)
				const session = sessions.forSession(sessionId)
				const record = yield* session.getRun(run.turn)
				const calls = new Map<string, ActivityToolCall>()
				if (record === null || record.firstSeq === null) {
					return []
				}
				const lastSeq = record.lastSeq ?? record.firstSeq
				let afterSeq: number | null = record.firstSeq - 1
				while (afterSeq !== null && afterSeq < lastSeq) {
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
						if (
							event.type === "agent.tool_use" ||
							event.type === "agent.mcp_tool_use" ||
							event.type === "agent.custom_tool_use"
						) {
							if (calls.has(event.id)) {
								continue
							}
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
									? { input: JSON.stringify(event.input).slice(0, MAX_ACTIVITY_INPUT_LENGTH) }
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
				return [...calls.values()]
			})

		return handlers.handle("list", ({ query }) =>
			handled(
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const after =
						query.page === undefined ? null : Option.getOrUndefined(decodeCursor(query.page))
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
					const runs = yield* tenants.forTenant(workspaceId).listRunIndex(
						{
							workspace_id: workspaceId,
							...scope,
							finished_after_ms: from,
							finished_before_ms: to,
						},
						after,
						RUNS_PER_PAGE,
					)
					yield* appendWorkspaceAudit({
						workspace_id: workspaceId,
						action: "activity.listed",
						resource_id: workspaceId,
						detail: {
							from: DateTime.formatIso(since),
							to: DateTime.formatIso(until),
							...scope,
							inputs: query.include === "inputs",
							...(query.page === undefined ? {} : { page: query.page }),
						},
					})
					const data: Array<ActivityToolCall> = []
					let next = runs.next
					for (const run of runs.data) {
						if (run.tool_calls > 0) {
							data.push(...(yield* callsOf(run, query.include === "inputs")))
						}
						if (data.length >= CALLS_PER_PAGE && run !== runs.data.at(-1)) {
							next = { finished_at: run.finished_at, id: run.id }
							break
						}
					}
					return {
						data,
						next_page: next === null ? null : pageToken(next.finished_at, next.id),
					}
				}),
			),
		)
	}),
)
