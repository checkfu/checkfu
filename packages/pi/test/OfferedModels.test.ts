import type { Api, Model } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import kept from "../scripts/delisted-models.json" with { type: "json" }
import { BEARER_KEY_ROUTE, deriveStoredProvider } from "../src/Providers/CatalogProviders.ts"
import { loadModelTables } from "../src/Providers/ModelTables.ts"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import { modelRetirement } from "../src/Providers/Retirements.ts"
import offered from "./fixtures/offered-models-v0.0.9.json" with { type: "json" }

const env = {
	OPENAI_API_KEY: "sk-fixture",
	ANTHROPIC_API_KEY: "sk-ant-fixture",
	OPENROUTER_API_KEY: "sk-or-fixture",
	CLOUDFLARE_AI_API_KEY: "fixture",
	CLOUDFLARE_ACCOUNT_ID: "account",
	CLOUDFLARE_GATEWAY_ID: "gateway",
}

const modelsOf = async (id: string, base_url?: string) => {
	await loadModelTables([id])
	const stored =
		base_url === undefined
			? undefined
			: deriveStoredProvider(id, { base_url, format: "openai-completions", ...BEARER_KEY_ROUTE })
	return createProviderModels({
		env,
		customProviders: stored === undefined ? [] : [stored.spec],
	})
}

/** What the fixture holds of each model: context window, most output tokens, efforts, input price, output price. */
const factsOf = (model: Model<Api> | undefined) =>
	model === undefined
		? undefined
		: [
				model.contextWindow,
				model.maxTokens,
				model.reasoning
					? Object.entries({
							minimal: "",
							low: "",
							medium: "",
							high: "",
							...model.thinkingLevelMap,
						})
							.flatMap(([level, value]) => (level === "off" || value === null ? [] : [level]))
							.join(" ")
					: null,
				model.cost.input,
				model.cost.output,
			]

const REGENERATE =
	"These models left a list. Run `bun run catalog <directory of the pi-ai version before>` in packages/pi."

describe("the models that release v0.0.9 offered", () => {
	it.each(Object.entries(offered))(
		"of %s that left its list keep their limits, efforts and price, or name a model to move to",
		async (id, list) => {
			const models = await modelsOf(id, "base_url" in list ? list.base_url : undefined)
			const left = new Set(
				Object.entries(kept).flatMap(([provider, saved]) =>
					provider === id ? Object.keys(saved) : [],
				),
			)
			const lost = Object.entries(list.models).filter(([model, facts]) => {
				if (modelRetirement(`${id}/${model}`) !== undefined) {
					return false
				}
				const now = factsOf(models.getModel(id, model))
				// A provider may change the numbers of a model it still lists.
				return left.has(model)
					? JSON.stringify(now) !== JSON.stringify(facts)
					: now === undefined ||
							(facts[2] !== null && now[2] === null) ||
							(facts[3] !== 0 && now[3] === 0)
			})
			expect(lost, REGENERATE).toEqual([])
		},
	)

	it("keep the same facts on OpenRouter through the gateway", async () => {
		const models = await modelsOf("cloudflare-ai-gateway")
		const direct = await modelsOf("openrouter")
		for (const model of Object.keys(kept.openrouter)) {
			expect(
				factsOf(models.getModel("cloudflare-ai-gateway", `openrouter/${model}`)),
				model,
			).toEqual(factsOf(direct.getModel("openrouter", model)))
		}
	})

	it("stay refused where v0.0.9 refused them for a context window under the least one", async () => {
		const openrouter = await modelsOf("openrouter")
		expect(openrouter.getModel("openrouter", "mistralai/mistral-saba")).toBeUndefined()
		const huggingface = await modelsOf("huggingface", offered.huggingface.base_url)
		expect(huggingface.getModel("huggingface", "Qwen/Qwen2.5-Coder-32B-Instruct")).toBeUndefined()
	})
})
