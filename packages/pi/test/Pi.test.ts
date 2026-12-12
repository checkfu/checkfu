import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { sandboxContainerImage } from "../src/ContainerImage.ts"
import { ACTIVE_HARNESS_IDS, HARNESS_IDS, isAgentHarness } from "../src/Host/SessionProtocol.ts"

describe("@checkfu/pi", () => {
	it("ships the Pi sandbox Dockerfile in its package container directory", () => {
		const image = sandboxContainerImage()
		expect(image.dockerfile).toBe("container/Sandbox.Dockerfile")
		expect(existsSync(join(image.context, image.dockerfile))).toBe(true)
	})

	it("only exposes the Pi harness", () => {
		expect(HARNESS_IDS).toEqual(["pi"])
		expect(ACTIVE_HARNESS_IDS).toEqual(["pi"])
		expect(isAgentHarness("pi")).toBe(true)
		expect(isAgentHarness("custom")).toBe(false)
	})
})
