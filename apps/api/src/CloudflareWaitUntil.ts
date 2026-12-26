import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"

/** Optional background-promise retainer (for example `DurableObjectState.waitUntil`) outside HTTP requests. */
export const BackgroundWaitUntil = Context.Reference<((promise: Promise<unknown>) => void) | null>(
	"@checkfu/api/BackgroundWaitUntil",
	{ defaultValue: () => null },
)

/**
 * Forks `work` into `scope` (preserving cancellation and test cleanup) and, when
 * called inside a Cloudflare Worker request handler, registers the fiber's completion
 * with `Cloudflare.WorkerExecutionContext.waitUntil` so `workerd` keeps the request's
 * I/O context and `EventLifetime` open until the background task settles.
 *
 * Outside a Cloudflare Worker request (Node unit tests, Durable Objects, or module
 * startup), this behaves identically to `Effect.forkIn(work, scope)`.
 */
export const forkBackground = (
	work: Effect.Effect<void>,
	scope: Scope.Scope,
): Effect.Effect<Fiber.Fiber<void, never>> =>
	Effect.gen(function* () {
		const fiber = yield* Effect.forkIn(work, scope)
		yield* retainInWorkerContext(Fiber.await(fiber).pipe(Effect.asVoid))
		return fiber
	})

const hasActiveWorkerRequest = (ctx: Cloudflare.WorkerExecutionContext["Service"]): boolean => {
	try {
		return ctx.raw !== undefined
	} catch {
		return false
	}
}

export const isInsideWorkerRequest: Effect.Effect<boolean> = Effect.gen(function* () {
	const ctx = yield* Cloudflare.WorkerExecutionContext
	return hasActiveWorkerRequest(ctx)
}).pipe(Effect.catchDefect(() => Effect.succeed(false)))

const invokeWaitUntil = (
	waitUntil: (promise: Promise<unknown>) => void,
	promise: Promise<unknown>,
): void => {
	try {
		waitUntil(promise)
	} catch {
		// Ignore outside an active Durable Object waitUntil context.
	}
}

export const retainInWorkerContext = (effect: Effect.Effect<void>): Effect.Effect<void> =>
	Effect.gen(function* () {
		const ctx = yield* Cloudflare.WorkerExecutionContext
		if (hasActiveWorkerRequest(ctx)) {
			yield* ctx.waitUntil(effect).pipe(
				Effect.provide(RuntimeContext.phantom),
				Effect.catchDefect(() => Effect.void),
			)
			return
		}
		const waitUntil = yield* BackgroundWaitUntil
		if (waitUntil !== null) {
			const services = yield* Effect.context<never>()
			invokeWaitUntil(
				waitUntil,
				Effect.runPromiseWith(services)(effect.pipe(Effect.catchDefect(() => Effect.void))).catch(
					() => undefined,
				),
			)
		}
	})

/** Runs `work` to its end also when the caller is interrupted. The caller then ends at once, without waiting for it, and a failure is logged. */
export const outliveInterrupt = <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
	Effect.gen(function* () {
		const fiber = yield* Effect.forkDetach(work, { startImmediately: true })
		yield* retainInWorkerContext(Fiber.await(fiber).pipe(Effect.asVoid))
		return yield* Fiber.join(fiber).pipe(
			Effect.onInterrupt(() =>
				Fiber.join(fiber).pipe(
					Effect.catchCause((cause) =>
						Effect.logWarning("Work that outlived its caller failed", cause),
					),
					Effect.forkDetach,
				),
			),
		)
	})
