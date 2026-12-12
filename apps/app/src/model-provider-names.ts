import { CATALOG_PROVIDERS } from "@checkfu/pi/catalog-providers"
import { HOST_CREDENTIAL_PROVIDER } from "@checkfu/sdk/Schemas"

/** Providers a workspace can save a key for. */
export const providerNames: ReadonlyMap<string, string> = new Map([
	...Array.from(CATALOG_PROVIDERS, ([id, { spec }]) => [id, spec.name] as const),
	[HOST_CREDENTIAL_PROVIDER, "TypeSafe System One"],
])

export const isProvider = (value: string): boolean => providerNames.has(value)

export const providerName = (id: string): string => providerNames.get(id) ?? id
