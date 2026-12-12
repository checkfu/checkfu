import { providerNames as catalogNames } from "@checkfu/integrations/provider-names"
import { HOST_CREDENTIAL_PROVIDER } from "@checkfu/sdk/Schemas"

// These take deployment settings besides a key, so a saved key alone cannot run them.
const deploymentOnly = new Set(["cloudflare-ai-gateway", "cloudflare-workers-ai"])

/** Providers a workspace can save a key for. A test holds this to the set the API accepts. */
export const providerNames: ReadonlyMap<string, string> = new Map([
	...Object.entries(catalogNames).filter(([id]) => !deploymentOnly.has(id)),
	[HOST_CREDENTIAL_PROVIDER, "TypeSafe System One"],
])

export const isProvider = (value: string): boolean => providerNames.has(value)

export const providerName = (id: string): string => providerNames.get(id) ?? id
