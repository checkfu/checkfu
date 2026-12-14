import { randomUUID } from "node:crypto"
import { sandboxContainerImage } from "@checkfu/pi/container-image"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { layerPlatform } from "../../src/Sandbox/PlatformSandboxes.ts"
import { Sandboxes } from "../../src/Sandbox/Sandboxes.ts"
import { TestRuntimeContext } from "../helpers/ApiHarness.ts"
import { sandboxesContract } from "../SandboxesContract.ts"
import { buildImage, dockerSandboxPlatform, removeContainers } from "./DockerSandboxPlatform.ts"
import { waitForDocker } from "./WorkerdStack.ts"

describe("a platform's sandboxes keep the sandbox contract through layerPlatform", () => {
	const owner = randomUUID()
	let layer: Layer.Layer<Sandboxes> | undefined

	beforeAll(async () => {
		await waitForDocker()
		const { context, dockerfile } = sandboxContainerImage()
		const image = await Effect.runPromise(buildImage(context, dockerfile))
		layer = layerPlatform(Effect.succeed(dockerSandboxPlatform(image, owner))).pipe(
			Layer.provide(TestRuntimeContext),
		)
	}, 300_000)

	afterAll(async () => {
		await Effect.runPromise(removeContainers(owner))
	}, 60_000)

	it.each([
		{
			name: "a second line",
			command: String.raw`printf '\n/extra' >> "$HOME/.checkfu/incarnation"`,
		},
		{ name: "a NUL byte", command: String.raw`printf '\000' >> "$HOME/.checkfu/incarnation"` },
	])(
		"refuses a marker with $name appended",
		async ({ command }) => {
			if (layer === undefined) {
				throw new Error("The image did not build.")
			}
			const key = `damaged-${crypto.randomUUID()}`
			await Effect.runPromise(
				Effect.gen(function* () {
					const sandboxes = yield* Sandboxes
					yield* Effect.ensuring(
						Effect.gen(function* () {
							const sandbox = yield* sandboxes.open(key)
							const changed = yield* sandbox.exec(command)
							expect(changed.exitCode).toBe(0)
							const refused = yield* Effect.flip(sandbox.exec(["true"]))
							expect(refused.message).toContain("machine was replaced")
							const reopened = yield* Effect.flip(sandboxes.open(key))
							expect(reopened.message).toContain("machine could not be marked")
						}),
						Effect.ignore(sandboxes.remove(key)),
					)
				}).pipe(Effect.provide(layer)),
			)
		},
		120_000,
	)

	it.each(sandboxesContract.map((clause, index) => ({ name: clause.name, clause, index })))(
		"$name",
		async ({ clause, index }) => {
			if (layer === undefined) {
				throw new Error("The image did not build.")
			}
			await Effect.runPromise(clause.check(`contract-${index}`).pipe(Effect.provide(layer)))
		},
		120_000,
	)
})
