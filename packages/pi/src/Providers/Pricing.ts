import type { Api, Model } from "@earendil-works/pi-ai"
import { ZERO_COST, getIndexedCost } from "./CatalogCapabilities.ts"
import { getOpenRouterCatalogEntry, PI_CATALOG_SOURCE } from "./CatalogIndex.ts"
import type { ResolvedProviderModelPlan } from "./ModelPlans.ts"
import { isFreeVariantId, resolveProviderModelPlan } from "./ModelResolution.ts"
import { correctedPriceSource } from "./PriceCorrections.ts"
import { allProviders, findProvider } from "./Providers.ts"
import { refreshedRates } from "../Protocol/Pricing.ts"
import type { RefreshedModelRates, RefreshedPriceTable } from "../Protocol/Pricing.ts"
import type { ProviderRuntimeConfig, ProviderSpec } from "./Types.ts"

/** The pricing source of a model whose price the operator set on its custom provider. */
const OPERATOR_PRICE_SOURCE = "operator"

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

/** The catalog's price of a model one of its tables holds. */
export const catalogCost = (
	plan: Exclude<ResolvedProviderModelPlan, { readonly kind: "synthesized" }>,
): Model<Api>["cost"] =>
	plan.kind !== "listed" && plan.isFreeVariant === true
		? ZERO_COST
		: plan.kind === "indexed"
			? (getIndexedCost(plan.entry.costIndex) ?? ZERO_COST)
			: plan.model.cost

const zeroTokenRates = ({ input, output, cacheRead, cacheWrite }: Model<Api>["cost"]): boolean =>
	input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0

/** A refreshed table holds four token rates a model, so a price with tiers or an image-output rate stays the catalog's. */
const keepsCatalogPrice = (cost: Model<Api>["cost"]): boolean =>
	(cost.tiers ?? []).length > 0 || cost.imageOutput !== undefined

const listedPlan = (plan: ResolvedProviderModelPlan | undefined) =>
	plan === undefined || plan.kind === "synthesized" || !plan.cataloged ? undefined : plan

/**
 * What the catalog lists for a provider's model, once its table has loaded. As in a session, a list that
 * says zero does not know the price.
 */
export const listedCost = (spec: ProviderSpec, modelId: string): Model<Api>["cost"] | undefined => {
	const plan = listedPlan(resolveProviderModelPlan(spec, modelId, 0))
	const cost = plan === undefined ? undefined : catalogCost(plan)
	return cost === undefined || zeroTokenRates(cost) ? undefined : cost
}

/** The models of a refreshed table that keep a catalog price whose four base rates differ from the table's. */
export const catalogPricesBehind = (
	table: RefreshedPriceTable,
): ReadonlyArray<{
	readonly provider: string
	readonly model: string
	readonly catalog: RefreshedModelRates
	readonly refreshed: RefreshedModelRates
}> =>
	Object.entries(table.prices).flatMap(([provider, models]) => {
		const spec = findProvider(provider)
		if (spec === undefined) {
			return []
		}
		return Object.entries(models).flatMap(([model, refreshed]) => {
			const listed = listedPlan(resolveProviderModelPlan(spec, model))
			const cost = listed === undefined ? undefined : catalogCost(listed)
			if (cost === undefined || !keepsCatalogPrice(cost)) {
				return []
			}
			const catalog = {
				input: cost.input,
				output: cost.output,
				cache_read: cost.cacheRead,
				cache_write: cost.cacheWrite,
			}
			const same =
				catalog.input === refreshed.input &&
				catalog.output === refreshed.output &&
				catalog.cache_read === refreshed.cache_read &&
				catalog.cache_write === refreshed.cache_write
			return same ? [] : [{ provider, model, catalog, refreshed }]
		})
	})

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
	const listed = listedPlan(plan)
	const refreshed =
		listed !== undefined && keepsCatalogPrice(catalogCost(listed))
			? undefined
			: refreshedRates(config.refreshedPrices, model.provider, model.id)
	if (refreshed !== undefined) {
		const { input, output, cache_read, cache_write } = refreshed.rates
		return {
			type: "catalog",
			source: refreshed.source,
			explicitlyFree: input === 0 && output === 0 && cache_read === 0 && cache_write === 0,
			refreshed: refreshed.rates,
		}
	}
	if (listed === undefined) {
		return { type: "unknown", reason: "unlisted_model" }
	}
	// An exact OpenRouter entry also retains its identity on the delegated Gateway route.
	const cost =
		listed.kind === "indexed" &&
		isFreeVariantId(listed.entry.id) &&
		getOpenRouterCatalogEntry(listed.entry.id) === listed.entry
			? getIndexedCost(listed.entry.costIndex)
			: undefined
	return {
		type: "catalog",
		source:
			correctedPriceSource(listed.kind === "indexed" ? listed.entry.id : listed.model.id) ??
			PI_CATALOG_SOURCE,
		explicitlyFree:
			cost !== undefined &&
			zeroTokenRates(cost) &&
			(cost.imageOutput === undefined || cost.imageOutput === 0) &&
			(cost.tiers?.every(zeroTokenRates) ?? true),
	}
}
