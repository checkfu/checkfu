import {
	BUILTIN_PROVIDERS,
	DEFAULT_PROVIDER_MODELS,
	allProviders,
	checkProviderCredentials,
	findProvider,
	formatSupportedProviders,
	resolveModelSpecifier,
} from "../Providers/Catalog.ts"
import type {
	ProviderRuntimeConfig,
	ProviderSpec,
	ResolvedModelSpecifier,
} from "../Providers/Catalog.ts"
import { listPrimaryModels } from "../Providers/ModelPlans.ts"
import { PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW } from "./PiContextBudget.ts"

export { allProviders }

/** Map from built-in provider ID to its API key environment variable name. */
export const PROVIDER_API_KEY_ENV: Readonly<Record<string, string>> = Object.fromEntries(
	BUILTIN_PROVIDERS.flatMap((provider) =>
		provider.auth.kind === "bearer" || provider.auth.kind === "api_key_header"
			? [[provider.id, provider.auth.env] as const]
			: [],
	),
)

/** Resolves a model specifier against built-in and custom providers enforcing the minimum context window. */
export const resolveCatalogModel = (
	requestedModelId: string,
	customProviders?: ReadonlyArray<ProviderSpec>,
): ResolvedModelSpecifier | null =>
	resolveModelSpecifier(requestedModelId, {
		...(customProviders === undefined ? {} : { customProviders }),
		minContextWindow: PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	})

/** Formats a human-readable summary of all supported built-in and custom providers. */
export const supportedProvidersDescription = (
	customProviders?: ReadonlyArray<ProviderSpec>,
): string => formatSupportedProviders(customProviders)

/** Validates that required credentials or bindings exist for the specified catalog provider. */
export const checkCatalogProviderCredentials = (
	providerId: string,
	config: Pick<ProviderRuntimeConfig, "env" | "aiBinding">,
	customProviders?: ReadonlyArray<ProviderSpec>,
) => {
	const provider = findProvider(providerId, customProviders)
	if (provider === undefined) {
		return {
			ok: false as const,
			missing: [] as ReadonlyArray<string>,
			message: `Unknown provider "${providerId}".`,
		}
	}
	return checkProviderCredentials(provider, config)
}

/**
 * Returns sorted model specifiers that pass catalog resolution: each built-in provider's default model, every model
 * in the catalog of a built-in provider that has one of its own (OpenAI and Anthropic), and the custom providers'.
 */
export const suggestedCatalogModelIds = (customProviders: ReadonlyArray<ProviderSpec>) => {
	const ids = new Set(DEFAULT_PROVIDER_MODELS.map(({ specifier }) => specifier))
	for (const provider of allProviders(customProviders)) {
		if (provider.source === "builtin") {
			for (const model of listPrimaryModels(provider.id)) {
				ids.add(model.id)
			}
		}
	}
	for (const provider of customProviders) {
		if (provider.defaultModel !== undefined) {
			ids.add(provider.defaultModel)
		}
		for (const modelId of Object.keys(provider.models ?? {})) {
			ids.add(`${provider.id}/${modelId}`)
		}
	}
	return [...ids].filter((id) => resolveCatalogModel(id, customProviders) !== null).sort()
}
