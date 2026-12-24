import * as Effect from "effect/Effect"
import * as Logger from "effect/Logger"
import * as References from "effect/References"
import { expect, it } from "vitest"
import { withObjectLogs } from "../src/ObjectLogs.ts"

it("puts an object's ids on what its methods and background work log, and the caller's trace on its methods", async () => {
	const lines: Array<unknown> = []
	const capture = Logger.make(({ fiber, message }) => {
		lines.push([message, fiber.getRef(References.CurrentLogAnnotations)])
	})
	const logged = Effect.provide(Logger.layer([capture]))
	const object = await Effect.runPromise(
		Effect.gen(function* () {
			const background = Effect.runPromiseWith(yield* Effect.context<never>())
			return {
				warn: () => Effect.logWarning("from a method"),
				alarm: () => Effect.promise(() => background(Effect.logWarning("from an alarm"))),
			}
		}).pipe(
			withObjectLogs(() => ({ session_id: "sess_1" })),
			logged,
		),
	)
	const traceId = await Effect.runPromise(
		Effect.gen(function* () {
			yield* object.warn()
			yield* object.alarm()
			return (yield* Effect.currentSpan).traceId
		}).pipe(Effect.withSpan("POST /v1/sessions"), Effect.orDie, logged),
	)
	await Effect.runPromise(object.warn().pipe(logged))
	expect(lines).toEqual([
		[["from a method"], { session_id: "sess_1", trace_id: traceId }],
		[["from an alarm"], { session_id: "sess_1" }],
		[["from a method"], { session_id: "sess_1" }],
	])
})
