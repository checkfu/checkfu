import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import { expect, it } from "vitest"
import { outliveInterrupt } from "../src/CloudflareWaitUntil.ts"

it.each([
	["leaves the failure to a caller who is still there", false, 0],
	["logs the failure once when the caller is gone", true, 1],
] as const)("%s", (_, gone, lines) => {
	const logged: Array<unknown> = []
	return Effect.gen(function* () {
		const gate = yield* Deferred.make<void>()
		const caller = yield* Effect.forkChild(
			outliveInterrupt(Effect.andThen(Deferred.await(gate), Effect.fail("refused"))),
			{ startImmediately: true },
		)
		if (gone) {
			yield* Fiber.interrupt(caller)
		}
		yield* Deferred.succeed(gate, undefined)
		const exit = yield* Fiber.await(caller)
		yield* Effect.sleep("20 millis")
		expect(Exit.hasInterrupts(exit)).toBe(gone)
		expect(logged).toHaveLength(lines)
	}).pipe(
		Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push(message))])),
		Effect.runPromise,
	)
})
