import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { vi } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import { makeWorkspaceHarness } from "./SessionWorkspaceHarness.ts"

vi.mock("@cloudflare/computer", async () => ({
	Workspace: (await import("./SessionWorkspaceHarness.ts")).SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

it.live("says that a rebuild is running instead of starting a second one", () =>
	Effect.gen(function* () {
		const machine = Promise.withResolvers<void>()
		let opened = 0
		const harness = makeWorkspaceHarness("build-env_1", {
			sandboxes: {
				open: () => {
					opened += 1
					return Effect.andThen(
						Effect.promise(() => machine.promise),
						Effect.fail(new SandboxError({ message: "No machine." })),
					)
				},
				remove: () => Effect.void,
			},
		})
		const object = yield* Effect.promise(() => harness.boot())
		const rebuild = object.environmentBuild(
			"env_1",
			{ type: "cloud", networking: { type: "unrestricted" }, setup: { script: "npm ci" } },
			"rebuild",
		)
		const first = yield* Effect.forkChild(rebuild)
		yield* Effect.promise(() => vi.waitFor(() => expect(opened).toBe(1)))
		expect(yield* rebuild).toMatchObject({ state: "pending", finished_at: null })
		expect(opened).toBe(1)
		machine.resolve()
		expect((yield* Fiber.await(first))._tag).toBe("Failure")
	}),
)
