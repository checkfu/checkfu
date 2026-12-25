import type { Api, Model } from "@earendil-works/pi-ai"
import { PI_AI_VERSION } from "@earendil-works/pi-ai/utils/version"
import { getIndexedCost } from "./CatalogCapabilities.ts"
import { getOpenRouterCatalogEntry, PI_CATALOG_SOURCE } from "./CatalogIndex.ts"
import { isFreeVariantId, resolveProviderModelPlan } from "./ModelResolution.ts"
import { allProviders } from "./Providers.ts"
import { refreshedRates } from "../Protocol/Pricing.ts"
import type { RefreshedModelRates } from "../Protocol/Pricing.ts"
import type { ProviderRuntimeConfig } from "./Types.ts"

/** The pricing source of a model whose price the operator set on its custom provider. */
const OPERATOR_PRICE_SOURCE = "operator"

/** The pricing source of a model read from the installed library's own tables, not from our saved index of it. */
export const LIBRARY_PRICE_SOURCE = `@earendil-works/pi-ai@${PI_AI_VERSION}`

export type ModelPriceEvidence =
	| {
			readonly type: "catalog"
			readonly source: string
			readonly explicitlyFree: boolean
			/** Rates a refreshed price table gives the model, in place of the catalog's. */
			readonly refreshed?: RefreshedModelRates
	  }
	| {
			readonly type: "unknown"
			readonly reason: "custom_provider" | "unlisted_model" | "price_unavailable"
	  }

const zeroTokenRates = ({ input, output, cacheRead, cacheWrite }: Model<Api>["cost"]): boolean =>
	input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0

export const modelPriceEvidence = (
	config: Pick<ProviderRuntimeConfig, "customProviders" | "minContextWindow" | "refreshedPrices">,
	model: Pick<Model<Api>, "provider" | "id">,
): ModelPriceEvidence => {
	const spec = allProviders(config.customProviders).find((item) => item.id === model.provider)
	if (spec === undefined) {
		return { type: "unknown", reason: "unlisted_model" }
	}
	const plan = resolveProviderModelPlan(spec, model.id, config.minContextWindow)
	if (spec.source === "custom") {
		const price = plan?.kind === "synthesized" ? plan.defaults.price : undefined
		return price === undefined
			? { type: "unknown", reason: "custom_provider" }
			: {
					type: "catalog",
					source: OPERATOR_PRICE_SOURCE,
					explicitlyFree: zeroTokenRates(price),
				}
	}
	const refreshed = refreshedRates(config.refreshedPrices, model.provider, model.id)
	if (refreshed !== undefined) {
		const { input, output, cache_read, cache_write } = refreshed.rates
		return {
			type: "catalog",
			source: refreshed.source,
			explicitlyFree: input === 0 && output === 0 && cache_read === 0 && cache_write === 0,
			refreshed: refreshed.rates,
		}
	}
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
		source: plan.kind === "indexed" ? PI_CATALOG_SOURCE : LIBRARY_PRICE_SOURCE,
		explicitlyFree:
			cost !== undefined &&
			zeroTokenRates(cost) &&
			(cost.imageOutput === undefined || cost.imageOutput === 0) &&
			(cost.tiers?.every(zeroTokenRates) ?? true),
	}
}
