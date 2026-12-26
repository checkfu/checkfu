import type * as Callback from "alchemy/Callback"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"

/** Runs a callback again later and counts the runs in its progress. */
export const reschedule = <A>(
	callback: Callback.Callback<A>,
	id: string,
	payload: A,
	after: Duration.Input = "2 seconds",
) =>
	Effect.gen(function* () {
		const status = yield* callback.getStatus(id)
		yield* callback.schedule(id, {
			after,
			payload,
			progress: (status?.progress ?? 0) + 1,
		})
	})
