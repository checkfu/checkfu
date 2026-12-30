import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { Effect, Queue, Stream } from "effect"
import { follow } from "./event-stream.ts"
import { sessionDetails } from "./session-details-api.ts"

export const watchSessionEvents = <A>(
	sessionId: string,
	after: number,
	select: (event: JsonSessionEvent) => A | undefined,
	signedOut: A,
) =>
	Stream.callback<A>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				let cursor = after
				return follow({
					open: (seq) => new EventSource(sessionDetails.streamUrl(sessionId, seq, false)),
					cursor: () => cursor,
					receive: (event) => {
						if (event.seq > cursor) {
							cursor = event.seq
							const value = select(event)
							if (value !== undefined) {
								Queue.offerUnsafe(queue, value)
							}
						}
					},
					mayRetry: (signal, after) => sessionDetails.probe(sessionId, signal, after),
					connection: () => undefined,
					complete: () => Queue.endUnsafe(queue),
					signedOut: () => {
						Queue.offerUnsafe(queue, signedOut)
						Queue.endUnsafe(queue)
					},
				})
			}),
			(stop) => Effect.sync(stop),
		),
	)
