import type { JsonSession, JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import { Command, Query, UiSchema } from "effect/ui"
import { Effect, Option, Queue, Schema, Stream } from "effect"
import { sessionDetails } from "../session-details-api.ts"
import type { JsonSessionOutputs } from "../session-details-api.ts"
import { checkfu } from "../api.ts"
import { EventBatch } from "../event-tail.ts"
import { CollectionError, collectionError } from "./Collection.ts"
import { valueOf } from "./query-result.ts"
import { SessionKey, SessionQueueChanged, SessionsChanged } from "./SessionCache.ts"

export { SessionKey } from "./SessionCache.ts"

/** Whether the session can change without a new event: something runs, or its machine is not asleep. */
const changesWithoutEvents = ({ archived_at, settled, machine }: JsonSession): boolean =>
	archived_at === null &&
	(settled === false || (machine !== undefined && machine.state !== "asleep"))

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
	// Leaving cancels the live stream's refresh, so the old snapshot may predate an archive.
	idleTimeToLive: 0,
	refetchInterval: (result) => {
		const session = valueOf(result)
		return session !== undefined && changesWithoutEvents(session) ? "15 seconds" : undefined
	},
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.sessions.retrieve(sessionId, signal),
			catch: collectionError,
		}),
	)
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
	invalidates: (args) => [
		ReadSession.entry(args),
		SessionsChanged,
		SessionUsageChanged,
		SessionQueueChanged,
	],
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
			const { watchSessionActivity } = yield* Effect.promise(() => import("../session-live.ts"))
			const queue = yield* Queue.unbounded<SessionActivity>()
			const emit = (message: SessionActivity) => Queue.offerUnsafe(queue, message)
			// A short loss can leave the event stream open, so only the browser says that it ended.
			const online = () => emit(SessionActivity.Recovered())
			yield* Effect.acquireRelease(
				Effect.sync(() => {
					window.addEventListener("online", online)
					let newest = after
					return watchSessionActivity({
						batch: new EventBatch((events) => {
							newest = events.reduce((last, event) => Math.max(last, event.seq), newest)
							emit(SessionActivity.Events({ events }))
						}),
						open: (cursor) => new EventSource(sessionDetails.streamUrl(sessionId, cursor)),
						storedCursor: () => newest,
						mayRetry: (signal, after) => sessionDetails.probe(sessionId, signal, after),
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
				(stop) =>
					Effect.sync(() => {
						window.removeEventListener("online", online)
						stop()
					}),
			)
			return Stream.fromQueue(queue)
		}),
	)
