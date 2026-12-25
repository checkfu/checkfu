import { describe, expect, it } from "vitest"
import { BEARER_KEY_ROUTE, deriveStoredProvider } from "../src/Providers/CatalogProviders.ts"
import { resolveProviderModelPlan } from "../src/Providers/ModelResolution.ts"
import { loadModelTables } from "../src/Providers/ModelTables.ts"
import { findProvider } from "../src/Providers/Providers.ts"
import { modelRetirement } from "../src/Providers/Retirements.ts"
import offered from "./fixtures/offered-models-v0.0.9.json" with { type: "json" }

const specOf = (id: string, base_url: string | undefined) =>
	base_url === undefined
		? findProvider(id)
		: deriveStoredProvider(id, { base_url, format: "openai-completions", ...BEARER_KEY_ROUTE })
				?.spec

describe("the models that release v0.0.9 offered", () => {
	it.each(Object.entries(offered))(
		"of %s keep their limits, reasoning and price, or name a model to move to",
		async (id, list) => {
			await loadModelTables([id])
			const spec = specOf(id, "base_url" in list ? list.base_url : undefined)
			if (spec === undefined) {
				throw new Error(`${id} is not a provider any more.`)
			}
			const lost = list.models.filter((model) => {
				const plan = resolveProviderModelPlan(spec, model)
				const described = plan !== undefined && plan.kind !== "synthesized" && plan.cataloged
				return !described && modelRetirement(`${id}/${model}`) === undefined
			})
			expect(
				lost,
				"These models left a list. Run `bun run catalog <directory of the pi-ai version before>` in packages/pi.",
			).toEqual([])
		},
	)
})
