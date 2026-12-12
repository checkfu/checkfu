import * as Context from "effect/Context"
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

/** Wire-safe chunk emitted by `SessionDO.subscribeEvents()` so RPC streams resolve immediately even on idle sessions. */
export type SessionEventStreamChunk =
	| { readonly _tag: "ready"; readonly latestSeq?: number }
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
	readonly subscribe: (sessionId: string) => Stream.Stream<SessionEventRow>
	readonly open: (sessionId: string) => Effect.Effect<SessionEventSubscription>
}

/** Effect service tag for the in-process session event pub/sub bus. */
export class SessionEventBus extends Context.Service<SessionEventBus, SessionEventBusService>()(
	"@checkfu/api/Session/SessionEventBus",
) {}

/** Creates an in-memory `SessionEventBusService` fanout map keyed by session ID. */
export const makeSessionEventBus = (): SessionEventBusService => {
	const subscribers = new Map<string, Set<Queue.Queue<SessionEventRow>>>()

	const addSubscriber = (sessionId: string, queue: Queue.Queue<SessionEventRow>) => {
		let set = subscribers.get(sessionId)
		if (set === undefined) {
			set = new Set()
			subscribers.set(sessionId, set)
		}
		set.add(queue)
	}

	const removeSubscriber = (sessionId: string, queue: Queue.Queue<SessionEventRow>) => {
		const set = subscribers.get(sessionId)
		if (set !== undefined) {
			set.delete(queue)
			if (set.size === 0) {
				subscribers.delete(sessionId)
			}
		}
	}

	const open = (sessionId: string): Effect.Effect<SessionEventSubscription> =>
		Effect.gen(function* () {
			const queue = yield* Queue.unbounded<SessionEventRow>()
			addSubscriber(sessionId, queue)
			const close = Effect.gen(function* () {
				removeSubscriber(sessionId, queue)
				yield* Queue.shutdown(queue)
			})
			return {
				stream: Stream.fromQueue(queue).pipe(Stream.ensuring(close)),
				close,
			}
		})

	return {
		publish: (sessionId, event) =>
			Effect.gen(function* () {
				const set = subscribers.get(sessionId)
				if (set === undefined || set.size === 0) {
					return
				}
				for (const queue of set) {
					yield* Queue.offer(queue, event).pipe(Effect.ignore)
				}
			}),
		open,
		subscribe: (sessionId) => Stream.unwrap(Effect.map(open(sessionId), ({ stream }) => stream)),
	}
}

/** Live `SessionEventBus` layer providing an in-process session event fanout bus. */
export const SessionEventBusLive = Layer.sync(SessionEventBus, makeSessionEventBus)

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
	const open = (sessionId: string): Effect.Effect<SessionEventSubscription> =>
		Effect.suspend(() => {
			const subScope = Scope.makeUnsafe()
			const close = Scope.close(subScope, Exit.void)
			const raw = sessions.forSession(sessionId).subscribeEvents(sessionId)
			return Stream.peel(raw, Sink.head<SessionEventStreamChunk>()).pipe(
				Effect.provideService(Scope.Scope, subScope),
				Effect.onError((cause) => Scope.close(subScope, Exit.failCause(cause))),
				Effect.map(([head, rest]) => {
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
					return {
						stream,
						close,
						...(latestSeq === undefined ? {} : { latestSeq }),
					} satisfies SessionEventSubscription
				}),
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
