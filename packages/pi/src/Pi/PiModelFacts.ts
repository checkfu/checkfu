import type { ModelPricingSnapshot } from "../Protocol/Pricing.ts"
import { findProvider } from "../Providers/Catalog.ts"
import type { ProviderSpec } from "../Providers/Catalog.ts"
import { ZERO_COST, getIndexedCost } from "../Providers/CatalogCapabilities.ts"
import { resolveProviderModelPlan } from "../Providers/ModelResolution.ts"
import { modelPriceEvidence } from "../Providers/Pricing.ts"
import { resolveCatalogModel } from "./PiCatalog.ts"
import { PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW } from "./PiContextBudget.ts"
import { snapshotRequestPricing } from "./PiRequestPricing.ts"

/** What the catalog knows of a model before any request: its provider, sizes and token rates. */
export interface CatalogModelFacts {
	readonly provider: string
	/** The name the provider's catalog gives the model, or null when it names none. */
	readonly display_name: string | null
	readonly context_window: number
	readonly max_output_tokens: number | null
	readonly pricing: ModelPricingSnapshot
}

/** Reads a model's provider, context window, output limit and rates, or null when no provider resolves it. */
export const catalogModelFacts = (
	requestedModelId: string,
	customProviders?: ReadonlyArray<ProviderSpec>,
): CatalogModelFacts | null => {
	const resolved = resolveCatalogModel(requestedModelId, customProviders)
	const spec = resolved === null ? undefined : findProvider(resolved.provider, customProviders)
	const plan =
		resolved === null || spec === undefined
			? undefined
			: resolveProviderModelPlan(spec, resolved.modelId, PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW)
	if (resolved === null || spec === undefined || plan === undefined) {
		return null
	}
	const evidence = modelPriceEvidence(
		{
			...(customProviders === undefined ? {} : { customProviders }),
			minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
		},
		{ provider: spec.id, id: resolved.modelId },
	)
	if (plan.kind === "synthesized") {
		return {
			provider: spec.id,
			display_name: null,
			context_window: plan.contextWindow,
			max_output_tokens: plan.defaults.maxTokens ?? null,
			pricing: snapshotRequestPricing({ cost: plan.defaults.price ?? ZERO_COST }, evidence),
		}
	}
	const sized = plan.kind === "indexed" ? plan.entry : plan.model
	const cost =
		plan.kind !== "listed" && plan.isFreeVariant === true
			? ZERO_COST
			: plan.kind === "indexed"
				? (getIndexedCost(plan.entry.costIndex) ?? ZERO_COST)
				: plan.model.cost
	return {
		provider: spec.id,
		display_name: plan.kind === "indexed" ? null : plan.model.name,
		context_window: sized.contextWindow,
		max_output_tokens: sized.maxTokens,
		pricing: snapshotRequestPricing({ cost }, evidence),
	}
}
