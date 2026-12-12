import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import type { SessionEventRow } from "./SessionStore.ts"

/** Active subscription handle for streaming live events from a session. */
export interface SessionEventSubscription {
	readonly stream: Stream.Stream<SessionEventRow>
	readonly close: Effect.Effect<void>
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
