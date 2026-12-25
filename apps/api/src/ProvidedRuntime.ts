import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

/** Runs an effect with the runtime found when this was built, or a stand-in where there is none. */
export const providedRuntime = Effect.map(
	Effect.serviceOption(RuntimeContext),
	(runtime) =>
		<A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, E> =>
			Option.match(runtime, {
				onNone: () => effect.pipe(Effect.provide(RuntimeContext.phantom)),
				onSome: (ctx) => effect.pipe(Effect.provideService(RuntimeContext, ctx)),
			}),
)
