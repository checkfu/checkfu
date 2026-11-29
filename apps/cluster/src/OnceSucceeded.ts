import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"

export const onceSucceeded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.map(Semaphore.make(1), (lock) => {
		let value: { readonly current: A } | undefined
		return Effect.suspend(() =>
			value === undefined
				? lock.withPermits(1)(
						Effect.suspend(() =>
							value === undefined
								? Effect.tap(effect, (current) =>
										Effect.sync(() => {
											value = { current }
										}),
									)
								: Effect.succeed(value.current),
						),
					)
				: Effect.succeed(value.current),
		)
	})
