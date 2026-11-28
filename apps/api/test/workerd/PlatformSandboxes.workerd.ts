import { fileURLToPath } from "node:url"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterAll, beforeAll, describe, it } from "vitest"
import { layerPlatform } from "../../src/Sandbox/PlatformSandboxes.ts"
import type { Sandboxes } from "../../src/Sandbox/Sandboxes.ts"
import { TestRuntimeContext } from "../helpers/ApiHarness.ts"
import { sandboxesContract } from "../SandboxesContract.ts"
import { buildImage, dockerSandboxPlatform, removeContainers } from "./DockerSandboxPlatform.ts"
import { waitForDocker } from "./WorkerdStack.ts"

const IMAGE = fileURLToPath(new URL("../../src/Sandbox/image", import.meta.url))

describe("a platform's sandboxes keep the sandbox contract through layerPlatform", () => {
	let layer: Layer.Layer<Sandboxes> | undefined

	beforeAll(async () => {
		await waitForDocker()
		const image = await Effect.runPromise(buildImage(IMAGE))
		layer = layerPlatform(Effect.succeed(dockerSandboxPlatform(image))).pipe(
			Layer.provide(TestRuntimeContext),
		)
	}, 300_000)

	afterAll(async () => {
		await Effect.runPromise(removeContainers)
	}, 60_000)

	it.each(sandboxesContract.map((clause, index) => ({ name: clause.name, clause, index })))(
		"$name",
		async ({ clause, index }) => {
			if (layer === undefined) {
				throw new Error("The image did not build.")
			}
			await Effect.runPromise(
				clause.check(`contract-${index}-${Date.now().toString(36)}`).pipe(Effect.provide(layer)),
			)
		},
		120_000,
	)
})
