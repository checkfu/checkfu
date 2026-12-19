import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export class HarnessCallFailed extends Schema.TaggedError<
	HarnessCallFailed,
	{ readonly brand: unique symbol }
>()("HarnessCallFailed", { cause: Schema.Unknown }) {}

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

export const harnessCall = <A, E, R>(
	call: Effect.Effect<A, E, R>,
): Effect.Effect<A, HarnessCallFailed, R> =>
	Effect.catchCause(call, (cause): Effect.Effect<never, HarnessCallFailed> =>
		Cause.hasInterruptsOnly(cause)
			? Effect.interrupt
			: Effect.fail(new HarnessCallFailed({ cause })),
	)

export const HarnessLimits = Context.Reference<{
	readonly attempts: number
	readonly baseDelay: Duration.Input
	readonly interruptTimeout: Duration.Input
	readonly settleMargin: Duration.Input
}>("@checkfu/api/HarnessLimits", {
	defaultValue: () => ({
		attempts: 6,
		baseDelay: "500 millis",
		interruptTimeout: "30 seconds",
		settleMargin: "1 minute",
	}),
})
