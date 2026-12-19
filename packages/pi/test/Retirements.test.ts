import { describe, expect, it } from "vitest"
import { suggestedCatalogModelIds } from "../src/Pi/PiCatalog.ts"
import { resolveModelSpecifier } from "../src/Providers/Catalog.ts"
import { MODEL_RETIREMENTS, retiredModelReplacement } from "../src/Providers/Retirements.ts"

describe("model retirements", () => {
	it("names a replacement the catalog serves from the same provider for every retired model", () => {
		for (const { provider, model, replacedBy } of MODEL_RETIREMENTS) {
			expect(resolveModelSpecifier(replacedBy), model).toMatchObject({ provider, cataloged: true })
			expect(retiredModelReplacement(replacedBy), replacedBy).toBeUndefined()
		}
	})

	it("suggests no retired model", () => {
		const suggested = new Set(suggestedCatalogModelIds([]))
		for (const { provider, model } of MODEL_RETIREMENTS) {
			expect(suggested.has(model) || suggested.has(`${provider}/${model}`), model).toBe(false)
		}
	})

	it("answers the replacement the way the model was asked for, and leaves another provider's model alone", () => {
		expect(retiredModelReplacement("claude-3-opus-20240229")).toBe("claude-opus-5-5")
		expect(retiredModelReplacement("anthropic/claude-3-opus-20240229")).toBe(
			"anthropic/claude-opus-5-5",
		)
		expect(retiredModelReplacement("openai/claude-3-opus-20240229")).toBeUndefined()
		expect(retiredModelReplacement("claude-opus-5-5")).toBeUndefined()
	})
})
