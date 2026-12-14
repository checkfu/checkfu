import type { Api, Model } from "@earendil-works/pi-ai"
import { getIndexedCost } from "./CatalogCapabilities.ts"
import { getOpenRouterCatalogEntry, PI_CATALOG_SOURCE } from "./CatalogIndex.ts"
import { isFreeVariantId, resolveProviderModelPlan } from "./ModelResolution.ts"
import { allProviders } from "./Providers.ts"
import type { ProviderRuntimeConfig } from "./Types.ts"

export type ModelPriceEvidence =
	| { readonly type: "catalog"; readonly source: string; readonly explicitlyFree: boolean }
	| {
			readonly type: "unknown"
			readonly reason: "custom_provider" | "unlisted_model" | "price_unavailable"
	  }

const zeroTokenRates = ({ input, output, cacheRead, cacheWrite }: Model<Api>["cost"]): boolean =>
	input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0

export const modelPriceEvidence = (
	config: Pick<ProviderRuntimeConfig, "customProviders" | "minContextWindow">,
	model: Pick<Model<Api>, "provider" | "id">,
): ModelPriceEvidence => {
	const spec = allProviders(config.customProviders).find((item) => item.id === model.provider)
	if (spec === undefined) {
		return { type: "unknown", reason: "unlisted_model" }
	}
	if (spec.source === "custom") {
		return { type: "unknown", reason: "custom_provider" }
	}
	const plan = resolveProviderModelPlan(spec, model.id, config.minContextWindow)
	if (plan === undefined || plan.kind === "synthesized" || !plan.cataloged) {
		return { type: "unknown", reason: "unlisted_model" }
	}
	// An exact OpenRouter entry also retains its identity on the delegated Gateway route.
	const cost =
		plan.kind === "indexed" &&
		isFreeVariantId(plan.entry.id) &&
		getOpenRouterCatalogEntry(plan.entry.id) === plan.entry
			? getIndexedCost(plan.entry.costIndex)
			: undefined
	return {
		type: "catalog",
		source: PI_CATALOG_SOURCE,
		explicitlyFree:
			cost !== undefined &&
			zeroTokenRates(cost) &&
			(cost.imageOutput === undefined || cost.imageOutput === 0) &&
			(cost.tiers?.every(zeroTokenRates) ?? true),
	}
}
