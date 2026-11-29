import type { Api, Model } from "@earendil-works/pi-ai"
import { resolveProviderModelPlan } from "./ModelResolution.ts"
import { allProviders } from "./Providers.ts"
import type { ProviderRuntimeConfig } from "./Types.ts"

export type ModelPriceEvidence =
	| { readonly type: "catalog"; readonly source: string; readonly explicitlyFree: boolean }
	| {
			readonly type: "unknown"
			readonly reason: "custom_provider" | "unlisted_model" | "price_unavailable"
	  }

export const modelPriceEvidence = (
	config: ProviderRuntimeConfig,
	model: Model<Api>,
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
	return {
		type: "catalog",
		source: "@earendil-works/pi-ai@1.7.0",
		explicitlyFree: plan.isFreeVariant === true,
	}
}
