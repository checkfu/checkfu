import { describe, expect, it } from "vitest"
import { resolveModelSpecifier } from "../src/Providers/Catalog.ts"
import {
	MODEL_RETIREMENTS,
	modelRetirement,
	modelRetirementForNewAgents,
} from "../src/Providers/Retirements.ts"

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

	it.each([
		["cloudflare-ai-gateway/gpt-5", "cloudflare-ai-gateway/gpt-6.2-sol"],
		["cloudflare-ai-gateway/openai/o3", "cloudflare-ai-gateway/openai/gpt-6.2-sol"],
		["cloudflare-ai-gateway/o3-mini", "cloudflare-ai-gateway/gpt-5.6-sol"],
		["cloudflare-ai-gateway/o4-mini", "cloudflare-ai-gateway/gpt-5.6-terra"],
		["cloudflare-ai-gateway/gpt-4.1-nano", "cloudflare-ai-gateway/gpt-5.6-luna"],
		["cloudflare-ai-gateway/claude-sonnet-4-5", "cloudflare-ai-gateway/claude-sonnet-5-5"],
	])("moves a new agent from %s, which left the gateway's list, to %s", (model, replacedBy) => {
		expect(modelRetirement(model)).toBeUndefined()
		expect(modelRetirementForNewAgents(model)?.replacedBy).toBe(replacedBy)
		expect(resolveModelSpecifier(model), model).not.toBeNull()
	})

	it("names a gateway model for every replacement, and leaves the models the gateway lists alone", () => {
		for (const { model } of MODEL_RETIREMENTS) {
			const found = modelRetirementForNewAgents(`cloudflare-ai-gateway/${model}`)
			if (found !== undefined) {
				expect(resolveModelSpecifier(found.replacedBy), model).toMatchObject({
					provider: "cloudflare-ai-gateway",
					cataloged: true,
				})
			}
		}
		expect(modelRetirementForNewAgents("cloudflare-ai-gateway/gpt-5.1")).toBeUndefined()
		expect(modelRetirementForNewAgents("cloudflare-ai-gateway/gpt-6.2-sol")).toBeUndefined()
		expect(modelRetirementForNewAgents("openrouter/openai/o3")).toBeUndefined()
	})
})
