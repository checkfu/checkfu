import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

/** A call to the agent runtime's Worker that did not reach it, or did not come back. */
export class RuntimeUnreachable extends Schema.TaggedError<
	RuntimeUnreachable,
	{ readonly brand: unique symbol }
>()("RuntimeUnreachable", { method: Schema.String }) {}

export const isRuntimeUnreachable = Schema.is(RuntimeUnreachable)

/** A call to the agent runtime's Worker; one that fails in transport dies with RuntimeUnreachable. */
export const runtimeCall = <A, E, R>(
	method: string,
	call: Effect.Effect<A, E, R>,
): Effect.Effect<A, never, R> =>
	Effect.catchCause(call, (cause) =>
		Cause.hasInterruptsOnly(cause)
			? Effect.interrupt
			: Effect.andThen(
					Effect.logWarning("Agent runtime call failed", method, cause),
					Effect.die(new RuntimeUnreachable({ method })),
				),
	)
