import { Clock, Effect, Stream } from "effect"
import { Subscription } from "effect/ui"

/** Looks at the clock again each minute: a timer stands still while the computer sleeps. */
const sleepUntil = Effect.fnUntraced(function* (at: number) {
	let left = at - (yield* Clock.currentTimeMillis)
	while (left > 0) {
		yield* Effect.sleep(Math.min(left, 60_000))
		left = at - (yield* Clock.currentTimeMillis)
	}
})

export const approvalDeadline = <A>(
	deadlines: ReadonlyArray<number>,
	expired: number,
	message: (fields: { readonly at: number }) => A,
) => {
	const next = Math.min(...deadlines.filter((deadline) => deadline > expired))
	return (
		Number.isFinite(next) &&
		Subscription.make("next-approval-deadline", next, (at) =>
			Stream.fromEffect(sleepUntil(at).pipe(Effect.as(message({ at })))),
		)
	)
}
