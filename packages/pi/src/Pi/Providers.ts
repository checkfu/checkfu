import type { Api, Model } from "@earendil-works/pi-ai"
import type { MutableModels } from "@earendil-works/pi-ai/models"
import * as Effect from "effect/Effect"
import type {
	ProviderCredentialCheck,
	ProviderRuntimeConfig,
	ProviderSpec,
} from "../Providers/Catalog.ts"
import { loadModelTables } from "../Providers/ModelTables.ts"
import { allProviders } from "../Providers/Providers.ts"
import { createProviderModels, modelPriceEvidence } from "../Providers/Runtime.ts"
import type { ModelPriceEvidence } from "../Providers/Runtime.ts"
import type { RefreshedPriceTable } from "../Protocol/Pricing.ts"
import { checkCatalogProviderCredentials } from "./PiCatalog.ts"

interface PiProviderSessionContext {
	readonly sessionId: string
}

/** Operation admitted by the native runtime, available even when the Pi harness reopens. */
interface PiProviderOperationContext {
	readonly currentOperationId: () => string | null
	readonly managedProviderFetch?: ProviderRuntimeConfig["managedProviderFetch"]
	/** Providers whose definition a workspace saved with a credential this session runs on. */
	readonly storedProviders?: ReadonlyArray<ProviderSpec>
}

/** Per-session provider factory exposing model construction, pricing evidence, and credential checks. */
export interface PiSessionProviders {
	readonly openAIUsesApiKey?: boolean
	readonly createModels: (operation?: PiProviderOperationContext) => MutableModels
	readonly pricingFor: (
		model: Model<Api>,
		operation?: PiProviderOperationContext,
	) => ModelPriceEvidence
	readonly checkCredentials: (provider: string) => ProviderCredentialCheck
}

/** Service resolving `PiSessionProviders` for a given Pi session context. */
export interface PiProviderRuntimeService {
	readonly forSession: (context: PiProviderSessionContext) => Effect.Effect<PiSessionProviders>
}

const operationConfig = (config: ProviderRuntimeConfig, operation?: PiProviderOperationContext) => {
	const operationFetch = operation?.managedProviderFetch
	const known = new Set(allProviders(config.customProviders).map(({ id }) => id))
	const stored = (operation?.storedProviders ?? []).filter(({ id }) => !known.has(id))
	return {
		...config,
		...(stored.length === 0
			? {}
			: { customProviders: [...(config.customProviders ?? []), ...stored] }),
		...(operationFetch === undefined
			? {}
			: {
					managedProviderFetch: (provider: string) =>
						operationFetch(provider) ?? config.managedProviderFetch?.(provider),
				}),
	}
}

/**
 * Builds a `PiProviderRuntimeService` backed by a fixed `ProviderRuntimeConfig`. `refreshedPrices`
 * is read each time a session opens its providers.
 */
export const staticPiProviderRuntime = (
	baseConfig: ProviderRuntimeConfig,
	refreshedPrices: Effect.Effect<RefreshedPriceTable | null> = Effect.succeed(null),
): PiProviderRuntimeService => ({
	forSession: () =>
		Effect.map(
			Effect.zip(
				refreshedPrices,
				Effect.promise(() =>
					loadModelTables(allProviders(baseConfig.customProviders).map(({ id }) => id)),
				),
			),
			([prices]): PiSessionProviders => {
				const config = { ...baseConfig, env: { ...baseConfig.env }, refreshedPrices: prices }
				return {
					openAIUsesApiKey: config.env["OPENAI_API_KEY"]?.startsWith("sk-") === true,
					createModels: (operation) => createProviderModels(operationConfig(config, operation)),
					pricingFor: (model, operation) =>
						modelPriceEvidence(operationConfig(config, operation), model),
					checkCredentials: (provider) =>
						checkCatalogProviderCredentials(provider, config, config.customProviders),
				}
			},
		),
})
