import { providerNames as catalogProviderNames } from "@checkfu/integrations/provider-names"
import type { ProviderCredentialProvider } from "@checkfu/sdk/Schemas"

export const providerNames = {
	openai: catalogProviderNames.openai,
	anthropic: catalogProviderNames.anthropic,
	openrouter: catalogProviderNames.openrouter,
	typesafe: "TypeSafe System One",
	deepseek: catalogProviderNames.deepseek,
} as const satisfies Record<ProviderCredentialProvider, string>

export const isProvider = (value: string): value is ProviderCredentialProvider =>
	Object.hasOwn(providerNames, value)
