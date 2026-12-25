import { describe, expect, it } from "vitest"
import { resolveModelSpecifier } from "../src/Providers/Catalog.ts"
import { MODEL_RETIREMENTS, modelRetirement } from "../src/Providers/Retirements.ts"

describe("model retirements", () => {
	it("names a replacement the catalog serves from the same provider, with no retirement of its own", () => {
		for (const { provider, model, replacedBy } of MODEL_RETIREMENTS) {
			expect(resolveModelSpecifier(replacedBy), model).toMatchObject({ provider, cataloged: true })
			expect(modelRetirement(replacedBy), replacedBy).toBeUndefined()
		}
	})

	it("gives every model one real day", () => {
		for (const { model, retiresOn } of MODEL_RETIREMENTS) {
			expect(new Date(`${retiresOn}T00:00:00Z`).toISOString().slice(0, 10), model).toBe(retiresOn)
		}
		expect(new Set(MODEL_RETIREMENTS.map(({ model }) => model)).size).toBe(MODEL_RETIREMENTS.length)
	})

	it("answers the replacement the way the model was asked for, and leaves another provider's model alone", () => {
		expect(modelRetirement("claude-3-opus-20240229")?.replacedBy).toBe("claude-opus-5-5")
		expect(modelRetirement("anthropic/claude-3-opus-20240229")?.replacedBy).toBe(
			"anthropic/claude-opus-5-5",
		)
		expect(modelRetirement("openai/claude-3-opus-20240229")).toBeUndefined()
		expect(modelRetirement("claude-opus-5-5")).toBeUndefined()
	})

	it("leaves a model of the same name on a gateway or a cloud alone", () => {
		expect(modelRetirement("gpt-4o")).toBeDefined()
		for (const model of [
			"openrouter/openai/gpt-4o",
			"cloudflare-ai-gateway/gpt-4o",
			"cloudflare-ai-gateway/openai/gpt-4o",
			"cloudflare-workers-ai/gpt-4o",
		]) {
			expect(modelRetirement(model), model).toBeUndefined()
		}
	})
})
