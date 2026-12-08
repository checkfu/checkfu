import { MAX_PENDING_CURSOR_SESSIONS } from "@checkfu/domain/Automation/AutomationSessionCursors.aggregate"
import type { AutomationSessionPosition } from "@checkfu/domain/Automation/AutomationSessionCursors.aggregate"
import type {
	WorkflowResourceRefused,
	WorkflowResourceResult,
} from "@checkfu/domain/Automation/WorkflowResources.external"
import { ListingStore, listingCursor } from "@checkfu/domain/Listing/ListingStore"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import type { AutomationResourceNode, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { refuseWorkflowResource } from "./WorkflowResourceAccess.ts"

const unavailable = refuseWorkflowResource(
	"workflow_sessions_unavailable",
	"The Sessions step could not read the workspace.",
)
const tooManyPending = refuseWorkflowResource(
	"workflow_session_cursor_limit",
	"Too many Sessions are waiting to match the requested status.",
)
const TRANSCRIPT_EVENTS = 128
const TRANSCRIPT_BYTES = 4096
const utf8 = new TextEncoder()
const decoder = new TextDecoder()

type SessionsStep = Extract<AutomationResourceNode, { readonly type: "sessions" }>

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
	const listing = yield* ListingStore
	const sessions = yield* Session
	const views = yield* SessionView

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
		const admitted = yield* sessions.get(id)
		if (
			(admitted._tag !== "Idle" && admitted._tag !== "Running" && admitted._tag !== "Terminated") ||
			admitted.workspace_id !== workspace
		) {
			return "gone" as const
		}
		const ref = Session.ref(id)
		const snapshot = Option.getOrNull(
			yield* views.get(ref).pipe(Effect.mapError(() => unavailable)),
		)
		if (snapshot === null) {
			return "pending" as const
		}
		if (snapshot.workspace_id !== workspace || snapshot.agent_id !== query.agent_id) {
			return "gone" as const
		}
		const status =
			admitted._tag === "Idle" ? "idle" : admitted._tag === "Running" ? "running" : "terminated"
		if (query.status !== undefined && query.status !== status) {
			return status === "terminated" ? ("gone" as const) : ("pending" as const)
		}
		const page = yield* views
			.list(ref, {
				order: "desc",
				take: TRANSCRIPT_EVENTS,
			})
			.pipe(Effect.mapError(() => unavailable))
		if (!(yield* canRead(id, workspace))) {
			return "gone" as const
		}
		const lines = page.entries.toReversed().flatMap(({ event }) => {
			switch (event._tag) {
				case "user.message":
					return [`User: ${event.content.map(({ text }) => text).join("\n")}`]
				case "agent.message":
					return [`Agent: ${event.content.map(({ text }) => text).join("\n")}`]
				default:
					return []
			}
		})
		return {
			id,
			title: snapshot.title,
			created_at: DateTime.formatIso(snapshot.created_at),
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
		const add = Effect.fnUntraced(function* (id: string) {
			const found = yield* summarize(id, workspace, query)
			if (found === "pending") {
				pending.add(id)
			} else {
				pending.delete(id)
				if (found !== "gone") {
					items.push(found)
				}
			}
		})
		for (const id of pending) {
			if (items.length >= query.limit) {
				break
			}
			yield* add(id)
		}
		if (items.length < query.limit) {
			const page = yield* listing
				.page(
					{
						kind: "session",
						workspace_id: workspace,
						agent_id: query.agent_id,
						order: "asc",
						include_archived: true,
					},
					{ after: after ?? undefined, take: Math.max(10, query.limit * 2) },
				)
				.pipe(Effect.mapError(() => unavailable))
			for (const row of page.entries) {
				if (items.length >= query.limit) {
					break
				}
				yield* add(row.id)
				after = listingCursor(row)
			}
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
