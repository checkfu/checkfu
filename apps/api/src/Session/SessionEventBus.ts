import type * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import { SessionClient } from "./SessionClient.ts"
import type { SessionClientService } from "./SessionClient.ts"
import type { SessionEventRow } from "./SessionStore.ts"

/** Default maximum queued events per live subscriber before evicting slow readers. */
export const DEFAULT_MAX_EVENT_BUS_QUEUE_SIZE = 256

/** Default maximum concurrent live subscribers permitted per session. */
export const DEFAULT_MAX_EVENT_BUS_SUBSCRIBERS = 64

/** Configuration bounds for `makeSessionEventBus`. */
export interface SessionEventBusOptions {
	readonly maxQueueSize?: number
	readonly maxQueueBytes?: number
	readonly maxSubscribers?: number
}

/** Typed error raised when a session already has `maxSubscribers` active live subscribers. */
export class SessionEventBusLimitExceeded extends Data.TaggedError("SessionEventBusLimitExceeded")<{
	readonly sessionId: string
	readonly maxSubscribers: number
}> {}

/** Wire-safe chunk emitted by `SessionDO.subscribeEvents()` so RPC streams resolve immediately even on idle sessions. */
export type SessionEventStreamChunk =
	| { readonly _tag: "ready"; readonly latestSeq?: number }
	| {
			readonly _tag: "rejected"
			readonly reason: "too_many_subscribers"
			readonly limit: number
	  }
	| { readonly _tag: "event"; readonly row: SessionEventRow }

/** Active subscription handle for streaming live events from a session. */
export interface SessionEventSubscription {
	readonly stream: Stream.Stream<SessionEventRow>
	readonly close: Effect.Effect<void>
	readonly latestSeq?: number
}

/** Service interface for publishing and subscribing to live session events. */
export interface SessionEventBusService {
	readonly publish: (sessionId: string, event: SessionEventRow) => Effect.Effect<void>
	readonly subscribe: (
		sessionId: string,
	) => Stream.Stream<SessionEventRow, SessionEventBusLimitExceeded>
	readonly open: (
		sessionId: string,
	) => Effect.Effect<SessionEventSubscription, SessionEventBusLimitExceeded>
}

/** Effect service tag for the in-process session event pub/sub bus. */
export class SessionEventBus extends Context.Service<SessionEventBus, SessionEventBusService>()(
	"@checkfu/api/Session/SessionEventBus",
) {}

interface Entry {
	readonly row: SessionEventRow
	readonly cost: number
}

interface Reader {
	readonly queue: Queue.Queue<Entry, Cause.Done>
	bytes: number
}

// Four numeric fields and the UTF-8 strings held in memory. row.bytes describes the original
// event even when the queue holds only a preview and an R2 reference.
const encoder = new TextEncoder()
const retainedBytes = (row: SessionEventRow) =>
	32 +
	encoder.encode(row.payloadJson).length +
	encoder.encode(row.eventId).length +
	encoder.encode(row.type).length +
	encoder.encode(row.commitId ?? "").length +
	encoder.encode(row.spilloverR2Key ?? "").length

/** Creates a bounded in-memory `SessionEventBusService` fanout map keyed by session ID. */
export const makeSessionEventBus = (
	options: SessionEventBusOptions = {},
): SessionEventBusService => {
	const maxQueueSize = Math.max(
		1,
		Math.floor(options.maxQueueSize ?? DEFAULT_MAX_EVENT_BUS_QUEUE_SIZE),
	)
	const maxSubscribers = Math.max(
		1,
		Math.floor(options.maxSubscribers ?? DEFAULT_MAX_EVENT_BUS_SUBSCRIBERS),
	)
	const maxBytes = Math.max(1, options.maxQueueBytes ?? 1024 * 1024)
	const subscribers = new Map<string, Set<Reader>>()

	const closeReader = (sessionId: string, reader: Reader) => {
		const set = subscribers.get(sessionId)
		if (!set?.delete(reader)) {
			return
		}
		if (set.size === 0) {
			subscribers.delete(sessionId)
		}
		reader.bytes = 0
		Queue.endUnsafe(reader.queue)
		Queue.shutdownUnsafe(reader.queue)
	}

	const open = (
		sessionId: string,
	): Effect.Effect<SessionEventSubscription, SessionEventBusLimitExceeded> =>
		Effect.gen(function* () {
			let set = subscribers.get(sessionId)
			if (set !== undefined && set.size >= maxSubscribers) {
				return yield* new SessionEventBusLimitExceeded({ sessionId, maxSubscribers })
			}
			const queue = yield* Queue.bounded<Entry, Cause.Done>(maxQueueSize)
			set = subscribers.get(sessionId)
			if (set !== undefined && set.size >= maxSubscribers) {
				Queue.endUnsafe(queue)
				Queue.shutdownUnsafe(queue)
				return yield* new SessionEventBusLimitExceeded({ sessionId, maxSubscribers })
			}
			if (set === undefined) {
				set = new Set()
				subscribers.set(sessionId, set)
			}
			const reader: Reader = { queue, bytes: 0 }
			set.add(reader)
			const close = Effect.sync(() => closeReader(sessionId, reader))
			// Pull one row per demand. Taking a batch would hide its remainder from the byte limit.
			const stream = Stream.fromEffectRepeat(
				Effect.map(Queue.take(queue), ({ row, cost }) => {
					reader.bytes -= cost
					return row
				}),
			).pipe(Stream.ensuring(close))
			return { stream, close }
		})

	return {
		publish: (sessionId, event) =>
			Effect.sync(() => {
				const set = subscribers.get(sessionId)
				if (set === undefined || set.size === 0) {
					return
				}
				const entry = { row: event, cost: retainedBytes(event) }
				for (const reader of set) {
					if (reader.bytes + entry.cost > maxBytes || !Queue.offerUnsafe(reader.queue, entry)) {
						closeReader(sessionId, reader)
					} else {
						reader.bytes += entry.cost
					}
				}
			}),
		open,
		subscribe: (sessionId) => Stream.unwrap(Effect.map(open(sessionId), ({ stream }) => stream)),
	}
}

/** Live `SessionEventBus` layer providing an in-process session event fanout bus. */
export const SessionEventBusLive = Layer.sync(SessionEventBus, () => makeSessionEventBus())

const isEventChunk = (
	chunk: SessionEventStreamChunk,
): chunk is Extract<SessionEventStreamChunk, { readonly _tag: "event" }> => chunk._tag === "event"

/**
 * Creates a remote `SessionEventBusService` backed by `SessionDO.subscribeEvents()`.
 *
 * `open(sessionId)` eagerly peels the initial `{ _tag: "ready" }` sentinel chunk before
 * returning so the subscriber is guaranteed to be registered inside `SessionDO` before the
 * caller reads `getLatestSeq()`, while avoiding `toRpcStream` deadlocks on idle sessions.
 */
export const makeSessionEventBusRemote = (
	sessions: SessionClientService,
): SessionEventBusService => {
	const open = (
		sessionId: string,
	): Effect.Effect<SessionEventSubscription, SessionEventBusLimitExceeded> =>
		Effect.suspend(() => {
			const subScope = Scope.makeUnsafe()
			const close = Scope.close(subScope, Exit.void)
			const raw = sessions.forSession(sessionId).subscribeEvents(sessionId)
			return Stream.peel(raw, Sink.head<SessionEventStreamChunk>()).pipe(
				Effect.provideService(Scope.Scope, subScope),
				Effect.flatMap(([head, rest]) => {
					if (Option.isSome(head) && head.value._tag === "rejected") {
						return Effect.fail(
							new SessionEventBusLimitExceeded({
								sessionId,
								maxSubscribers: head.value.limit,
							}),
						)
					}
					const latestSeq =
						Option.isSome(head) && head.value._tag === "ready" ? head.value.latestSeq : undefined
					const afterReady =
						Option.isSome(head) && head.value._tag === "event"
							? Stream.concat(Stream.succeed(head.value), rest)
							: rest
					const stream = afterReady.pipe(
						Stream.filter(isEventChunk),
						Stream.map((chunk) => chunk.row),
						Stream.ensuring(close),
					)
					return Effect.succeed({
						stream,
						close,
						...(latestSeq === undefined ? {} : { latestSeq }),
					} satisfies SessionEventSubscription)
				}),
				Effect.onError((cause) => Scope.close(subScope, Exit.failCause(cause))),
			)
		})

	return {
		publish: () => Effect.void,
		open,
		subscribe: (sessionId) => Stream.unwrap(Effect.map(open(sessionId), ({ stream }) => stream)),
	}
}

/** Live `SessionEventBus` layer streaming live committed events directly from `SessionDO`. */
export const SessionEventBusRemoteLive = Layer.effect(
	SessionEventBus,
	Effect.map(SessionClient, makeSessionEventBusRemote),
)
