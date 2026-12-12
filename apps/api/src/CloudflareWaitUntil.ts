import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Scope from "effect/Scope"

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

export const retainInWorkerContext = (effect: Effect.Effect<void>): Effect.Effect<void> =>
	Effect.gen(function* () {
		const ctx = yield* Cloudflare.WorkerExecutionContext
		if (hasActiveWorkerRequest(ctx)) {
			yield* ctx.waitUntil(effect).pipe(
				Effect.provide(RuntimeContext.phantom),
				Effect.catchDefect(() => Effect.void),
			)
		}
	})
