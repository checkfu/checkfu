import type { IdleStopReason } from "@checkfu/sdk/Schemas"
import type { JsonSession, JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import { Command, Query, UiSchema } from "@effect/ui"
import { Effect, Option, Queue, Schema, Stream } from "effect"
import { sessionDetails } from "../session-details-api.ts"
import type { JsonSessionOutputs } from "../session-details-api.ts"
import { apiRequest, checkfu } from "../api.ts"
import { captureTurnOf } from "../session-capture.ts"
import { EventBatch } from "../event-tail.ts"
import { watchSessionActivity } from "../session-live.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { SessionsChanged } from "./SessionCache.ts"

export const SessionKey = { sessionId: Schema.String }
export const SessionOutputsChanged = Query.Tag("dashboard/SessionOutputsChanged")
export const SessionUsageChanged = Query.Tag("dashboard/SessionUsageChanged")
export const LatestOutputs = Schema.declare<JsonSessionOutputs>(
	(value): value is JsonSessionOutputs =>
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		value.type === "session_outputs",
)

export class ReadOutputs extends Query.Service<ReadOutputs>()("dashboard/ReadOutputs", {
	args: SessionKey,
	success: LatestOutputs,
	error: CollectionError,
	staleTime: 0,
	tags: [SessionOutputsChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: (signal) => sessionDetails.outputs(sessionId, signal),
			catch: collectionError,
		}),
	)
}
// The SDK fetch client already returns the wire types. Keep the ISO dates and the
// input objects intact so the same values can feed the transcript and trace export.
export const SessionSnapshot = Schema.declare<JsonSession>(
	(value): value is JsonSession =>
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		value.type === "session" &&
		"id" in value &&
		typeof value.id === "string" &&
		"agent" in value &&
		"usage" in value,
)
export const LiveEvent = Schema.declare<JsonSessionEvent>(
	(value): value is JsonSessionEvent =>
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"seq" in value &&
		Number.isSafeInteger(value.seq) &&
		"type" in value &&
		typeof value.type === "string",
)
export const EventPage = Schema.Struct({
	data: Schema.Array(LiveEvent),
	next_page: Schema.NullOr(Schema.String),
})
const StoredPage = Schema.Struct({ page: EventPage, cursor: Schema.NullOr(Schema.String) })
type StoredPage = typeof StoredPage.Type

const nextCursor = (last: StoredPage, pages: ReadonlyArray<StoredPage>) => {
	const next = last.page.next_page
	return next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
		? undefined
		: next
}

export const historyBlocked = (pages: ReadonlyArray<StoredPage>) => {
	const last = pages.at(-1)
	return last !== undefined && last.page.next_page !== null && nextCursor(last, pages) === undefined
}

export class ReadSession extends Query.Service<ReadSession>()("dashboard/ReadSession", {
	args: SessionKey,
	success: SessionSnapshot,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.sessions.retrieve(sessionId, signal),
			catch: collectionError,
		}),
	)
}

const RunSessionStatus = Schema.Literals([
	"starting",
	"running",
	"waiting",
	"idle",
	"terminated",
	"archived",
])
export const RunSessionActivity = Schema.Struct({
	seq: Schema.Int,
	status: RunSessionStatus,
	captureTurn: Schema.Int,
	review: Schema.optionalKey(Schema.String),
	issue: Schema.optionalKey(Schema.Struct({ turn: Schema.Int, reason: Schema.String })),
})
export const runSessionStopIssue = {
	end_turn: null,
	interrupted: "Interrupted",
	retries_exhausted: "Failed after retries",
	budget_reached: "Model budget limit reached",
	budget_unavailable: "Model spend could not be confirmed",
	refusal: "Reply refused",
	requires_action: null,
} satisfies Record<IdleStopReason["type"], string | null>
export const runSessionActivityOf = (
	event: JsonSessionEvent | undefined,
): typeof RunSessionActivity.Type | undefined => {
	switch (event?.type) {
		case "session.status_running":
			return { seq: event.seq, status: "running", captureTurn: 0 }
		case "session.status_idle": {
			const reason = event.stop_reason.type
			const review =
				event.stop_reason.type === "requires_action" ? event.stop_reason.event_ids[0] : undefined
			const issue =
				event.stop_details?.type === "refusal"
					? runSessionStopIssue.refusal
					: runSessionStopIssue[reason]
			return {
				seq: event.seq,
				status: reason === "requires_action" ? "waiting" : "idle",
				captureTurn: captureTurnOf(event) ?? 0,
				...(review === undefined ? {} : { review }),
				...(issue === null ? {} : { issue: { turn: event.turn, reason: issue } }),
			}
		}
		case "session.status_terminated":
			return { seq: event.seq, status: "terminated", captureTurn: 0 }
		case "session.archived":
			return { seq: event.seq, status: "archived", captureTurn: 0 }
		default:
			return undefined
	}
}

export class ReadRunSessionStatus extends Query.Service<ReadRunSessionStatus>()(
	"dashboard/ReadRunSessionStatus",
	{
		args: SessionKey,
		success: RunSessionActivity,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal): Promise<typeof RunSessionActivity.Type> => {
				const {
					data: [event],
				} = await apiRequest("sessions.events.list", {
					path: { session_id: sessionId },
					query: {
						limit: 1,
						order: "desc",
						types: [
							"session.status_running",
							"session.status_idle",
							"session.status_terminated",
							"session.archived",
						],
					},
					signal,
				})
				return runSessionActivityOf(event) ?? { seq: 0, status: "starting", captureTurn: 0 }
			},
			catch: collectionError,
		}),
	)
}

const hasUnconfirmedOutcome = async (
	sessionId: string,
	settled: { readonly seq: number; readonly turn: number },
	signal: AbortSignal,
): Promise<boolean> => {
	let page: string | null = String(settled.seq)
	do {
		const result: typeof EventPage.Type = await apiRequest("sessions.events.list", {
			path: { session_id: sessionId },
			query: {
				page,
				order: "desc",
				types: ["session.status_idle", "agent.mcp_tool_result", "agent.tool_result"],
			},
			signal,
		})
		for (const event of result.data) {
			if (event.seq >= settled.seq) {
				continue
			}
			if (event.type === "session.status_idle") {
				if (event.turn < settled.turn) {
					return false
				}
			} else if (
				(event.type === "agent.mcp_tool_result" || event.type === "agent.tool_result") &&
				event.unconfirmed === true
			) {
				return true
			}
		}
		page = result.next_page
	} while (page !== null)
	return false
}

const ToolOutcomeKey = { ...SessionKey, seq: Schema.Int, turn: Schema.Int }

export class ReadRunToolOutcome extends Query.Service<ReadRunToolOutcome>()(
	"dashboard/ReadRunToolOutcome",
	{
		args: ToolOutcomeKey,
		success: Schema.Boolean,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((args) =>
		Effect.tryPromise({
			try: (signal) => hasUnconfirmedOutcome(args.sessionId, args, signal),
			catch: collectionError,
		}),
	)
}

export class ReloadRunToolOutcome extends Command.Service<ReloadRunToolOutcome>()(
	"dashboard/ReloadRunToolOutcome",
	{
		args: ToolOutcomeKey,
		invalidates: (args) => [ReadRunToolOutcome.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadSessionEnvironmentName extends Query.Service<ReadSessionEnvironmentName>()(
	"dashboard/ReadSessionEnvironmentName",
	{
		args: { environmentId: Schema.String },
		success: Schema.String,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ environmentId }) =>
		Effect.tryPromise({
			try: async (signal) => (await checkfu.environments.retrieve(environmentId, signal)).name,
			catch: collectionError,
		}),
	)
}

export class ReadSessionHistory extends Query.InfiniteService<ReadSessionHistory>()(
	"dashboard/ReadSessionHistory",
	{
		args: SessionKey,
		page: StoredPage,
		items: ({ page }) => page.data,
		key: (event) => String(event.seq),
		cursor: Schema.String,
		next: (last, pages) => Option.fromUndefinedOr(nextCursor(last, pages)),
		error: CollectionError,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ sessionId }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => ({
				page: await sessionDetails.events(sessionId, Option.getOrUndefined(cursor), signal),
				cursor: Option.getOrNull(cursor),
			}),
			catch: collectionError,
		}),
	)
}

export class RefreshSession extends Command.Service<RefreshSession>()("dashboard/RefreshSession", {
	args: SessionKey,
	invalidates: (args) => [ReadSession.entry(args), SessionsChanged, SessionUsageChanged],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RestartSessionHistory extends Command.Service<RestartSessionHistory>()(
	"dashboard/RestartSessionHistory",
	{ args: SessionKey },
) {
	static readonly layer = this.toLayer((args) => ReadSessionHistory.reset(args))
}

export class RefreshSessionOutputs extends Command.Service<RefreshSessionOutputs>()(
	"dashboard/RefreshSessionOutputs",
	{ invalidates: () => [SessionOutputsChanged] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Text = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
export const Preview = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("agent.message"),
	content: Schema.Record(Schema.String, Schema.UndefinedOr(Text)),
	settled: Schema.optionalKey(Schema.Literal(true)),
})

export const SessionActivity = UiSchema.TaggedEnum({
	Events: { events: Schema.Array(LiveEvent) },
	Preview: { preview: Schema.NullOr(Preview) },
	Connection: { reconnecting: Schema.Boolean },
	SnapshotChanged: {},
	Captured: {},
	Recovered: {},
	SignedOut: {},
})
type SessionActivity = typeof SessionActivity.Type

export const followSession = (sessionId: string, after: number) =>
	Stream.unwrap(
		Effect.gen(function* () {
			const queue = yield* Queue.unbounded<SessionActivity>()
			const emit = (message: SessionActivity) => Queue.offerUnsafe(queue, message)
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					let newest = after
					return watchSessionActivity({
						batch: new EventBatch((events) => {
							newest = events.reduce((last, event) => Math.max(last, event.seq), newest)
							emit(SessionActivity.Events({ events }))
						}),
						open: (cursor) => new EventSource(sessionDetails.streamUrl(sessionId, cursor)),
						storedCursor: () => newest,
						mayRetry: (signal) => sessionDetails.probe(sessionId, signal),
						onPreview: (preview: SessionMessagePreview | undefined) =>
							emit(SessionActivity.Preview({ preview: preview ?? null })),
						onConnection: (state) =>
							emit(SessionActivity.Connection({ reconnecting: state === "reconnecting" })),
						onSnapshotChange: () => emit(SessionActivity.SnapshotChanged()),
						onCapture: () => emit(SessionActivity.Captured()),
						onRecovery: () => emit(SessionActivity.Recovered()),
						onSignedOut: () => emit(SessionActivity.SignedOut()),
					})
				}),
				(stop) => Effect.sync(stop),
			)
			return Stream.fromQueue(queue)
		}),
	)
