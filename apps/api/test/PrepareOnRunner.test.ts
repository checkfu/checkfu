import { describe, expect, it } from "@effect/vitest"
import type { RunnerMounts } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import { prepareOnRunner } from "../src/SelfHosted/PrepareOnRunner.ts"

describe("preparing a session on a self-hosted environment", () => {
	const prepare = (mounts: RunnerMounts | undefined) => Effect.succeed({ prepared: true, mounts })

	it.effect("gives the session its runner's folders", () =>
		Effect.gen(function* () {
			const mounts = [{ name: "docs", access: "read_only" as const }]
			expect(yield* prepareOnRunner(Effect.succeed({ mounts, seenAt: 1 }), prepare)).toEqual({
				prepared: true,
				mounts,
			})
			expect(yield* prepareOnRunner(Effect.succeed(null), prepare)).toEqual({ prepared: true })
		}),
	)

	it.effect.each([
		'Method "runner" not found on Durable Object',
		'The RPC receiver does not implement the method "runner".',
	])("prepares without folders while the object runs the release before (%s)", (message) =>
		Effect.gen(function* () {
			expect(yield* prepareOnRunner(Effect.die(new Error(message)), prepare)).toEqual({
				prepared: true,
			})
		}),
	)

	it.effect("still ends on any other failure of the object, and on one of the workspace", () =>
		Effect.gen(function* () {
			let prepared = 0
			const lost = yield* Effect.sandbox(
				prepareOnRunner(Effect.die(new Error("Network connection lost.")), () =>
					Effect.sync(() => {
						prepared += 1
					}),
				),
			).pipe(Effect.flip)
			expect(Cause.pretty(lost)).toContain("Network connection lost.")
			expect(prepared).toBe(0)

			const workspace = yield* Effect.sandbox(
				prepareOnRunner(Effect.succeed(null), () =>
					Effect.die(new Error('Method "prepare" not found on Durable Object')),
				),
			).pipe(Effect.flip)
			expect(Cause.pretty(workspace)).toContain('"prepare"')
		}),
	)
})
