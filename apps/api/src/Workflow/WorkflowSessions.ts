import type {
	AutomationSessionPosition,
	WorkflowResourceRefused,
	WorkflowResourceResult,
} from "@checkfu/domain/Automation"
import { listingCursor, parseListingCursor } from "@checkfu/domain/Listing"
import { SessionId } from "@checkfu/domain/Session"
import type { AutomationResourceNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { refuseWorkflowResource } from "./WorkflowResourceAccess.ts"

const MAX_PENDING_CURSOR_SESSIONS = 64
const CONCURRENT_SESSION_READS = 8

const tooManyPending = refuseWorkflowResource(
	"workflow_session_cursor_limit",
	"Too many Sessions are waiting to match the requested status.",
)
const TRANSCRIPT_EVENTS = 128
const TRANSCRIPT_BYTES = 4096
const utf8 = new TextEncoder()
const decoder = new TextDecoder()

type SessionsStep = Extract<AutomationResourceNode, { readonly type: "sessions" }>

const isRetryableRpcFailure = Schema.is(
	Schema.TaggedStruct("RpcCallError", {
		cause: Schema.Struct({ retryable: Schema.Literal(true) }),
	}),
)

const MessagePayload = Schema.fromJsonString(
	Schema.Struct({
		content: Schema.Array(Schema.Struct({ text: Schema.String })),
	}),
)
const decodeMessagePayload = Schema.decodeUnknownOption(MessagePayload)

/** Hosted deployments can check current Session ownership before a transcript leaves the workflow host. */
export const WorkflowSessionAccess = Context.Reference<
	(id: SessionId, workspace: WorkspaceId) => Effect.Effect<boolean, WorkflowResourceRefused>
>("@checkfu/api/WorkflowSessionAccess", {
	defaultValue: () => () => Effect.succeed(true),
})

interface SessionSummary {
	readonly id: string
	readonly title: string | null
	readonly created_at: string
	readonly transcript: string
}

const readableTranscript = (lines: ReadonlyArray<string>) => {
	const bytes = utf8.encode(lines.join("\n"))
	return bytes.byteLength > TRANSCRIPT_BYTES
		? decoder.decode(bytes.slice(bytes.byteLength - TRANSCRIPT_BYTES))
		: decoder.decode(bytes)
}

export const makeWorkflowSessions = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient

	const summarize = Effect.fnUntraced(function* (
		raw: string,
		workspace: WorkspaceId,
		query: SessionsStep,
	) {
		const id = SessionId.make(raw)
		const canRead = yield* WorkflowSessionAccess
		if (!(yield* canRead(id, workspace))) {
			return "gone" as const
		}
		const stub = sessions.forSession(id)
		const snapshot = yield* stub.getSnapshot()
		if (
			snapshot === null ||
			snapshot.meta.tenantId !== workspace ||
			snapshot.meta.agentId !== query.agent_id ||
			snapshot.details.deleted
		) {
			return "gone" as const
		}
		const { meta, state, details } = snapshot
		const status =
			details.archived || state.status === "terminated"
				? "terminated"
				: state.status === "running"
					? "running"
					: "idle"
		if (query.status !== undefined && query.status !== status) {
			return status === "terminated" ? ("gone" as const) : ("pending" as const)
		}
		const page = yield* stub.listEvents({
			order: "desc",
			limit: TRANSCRIPT_EVENTS,
			types: ["user.message", "agent.message"],
		})
		if (!(yield* canRead(id, workspace))) {
			return "gone" as const
		}
		const lines = page.data.toReversed().flatMap((row) => {
			const payload = Option.getOrUndefined(decodeMessagePayload(row.payloadJson))
			if (payload === undefined) {
				return []
			}
			const text = payload.content.map((block) => block.text).join("\n")
			switch (row.type) {
				case "user.message":
					return [`User: ${text}`]
				case "agent.message":
					return [`Agent: ${text}`]
				default:
					return []
			}
		})
		return {
			id,
			title: details.title,
			created_at: DateTime.formatIso(DateTime.makeUnsafe(meta.createdAt)),
			transcript: readableTranscript(lines),
		}
	})

	return Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		query: SessionsStep,
		previous?: AutomationSessionPosition,
	) {
		const items: Array<SessionSummary> = []
		const pending = new Set(previous?.pending)
		let after = previous?.after ?? null
		const read = (id: string) =>
			summarize(id, workspace, query).pipe(
				Effect.catchDefect((defect) =>
					isRetryableRpcFailure(defect)
						? Effect.fail(
								refuseWorkflowResource(
									"workflow_sessions_unavailable",
									"Session data is temporarily unavailable.",
								),
							)
						: Effect.die(defect),
				),
			)
		/** Reads sessions in order until the answer is full, never more at once than it still has room for. */
		const readUntilFull = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
			let done = 0
			while (done < ids.length && items.length < query.limit) {
				const room = Math.min(CONCURRENT_SESSION_READS, query.limit - items.length)
				const batch = ids.slice(done, done + room)
				const found = yield* Effect.forEach(
					batch,
					(id) => Effect.map(read(id), (session) => ({ id, session })),
					{ concurrency: CONCURRENT_SESSION_READS },
				)
				for (const { id, session } of found) {
					if (session === "pending") {
						pending.add(id)
						continue
					}
					pending.delete(id)
					if (session !== "gone") {
						items.push(session)
					}
				}
				done += batch.length
			}
			return done
		})
		yield* readUntilFull(Array.from(pending))
		if (items.length < query.limit) {
			const afterEntry = after === null ? undefined : parseListingCursor(after)
			const rows = yield* tenants.forTenant(workspace).pageListingRows(
				{
					kind: "session",
					workspace_id: workspace,
					agent_id: query.agent_id,
					order: "asc",
					include_archived: true,
				},
				afterEntry,
				Math.max(10, query.limit * 2),
			)
			const last = rows[(yield* readUntilFull(rows.map(({ id }) => id))) - 1]
			after = last === undefined ? after : listingCursor(last)
		}
		if (pending.size > MAX_PENDING_CURSOR_SESSIONS) {
			return yield* Effect.fail(tooManyPending)
		}
		return {
			exit: items.length === 0 ? "none" : "out",
			output: { sessions: items.map((item) => ({ ...item })), count: items.length },
			position: { after, pending: Array.from(pending) },
		} satisfies WorkflowResourceResult
	})
})
