import { storedProviderSpec } from "@checkfu/pi/catalog-providers"
import type { StoredProviderAddress } from "@checkfu/pi/provider-runtime"
import { allProviders, resolveCatalogModel } from "@checkfu/pi/providers"
import type { ProviderSpec } from "@checkfu/pi/providers"
import type { ProviderCredential, WorkspaceId } from "@checkfu/sdk/Schemas"
import { hasPublicHost } from "@checkfu/sdk/WebhookUrl"
import * as Effect from "effect/Effect"
import {
	ProviderCredentialRegistry,
	listWorkspaceProviderCredentials,
} from "./ProviderCredentialRegistry.ts"

const savedProviderSpec = ({ provider, base_url, format }: ProviderCredential) =>
	base_url === null || format === null
		? undefined
		: storedProviderSpec(provider, { base_url, format })

/**
 * The providers a model ID resolves against, and the saved credentials read to find them. A model no
 * deployment provider serves also resolves against the providers this workspace saved an address for
 * with a key; for any other model no credential is read.
 */
export const savedProvidersForModel = (
	modelId: string,
	customProviders: ReadonlyArray<ProviderSpec>,
	workspaceId: WorkspaceId,
): Effect.Effect<{
	readonly providers: ReadonlyArray<ProviderSpec>
	readonly credentials: ReadonlyArray<ProviderCredential>
}> =>
	Effect.gen(function* () {
		const registry = yield* ProviderCredentialRegistry
		if (registry === null || resolveCatalogModel(modelId, customProviders) !== null) {
			return { providers: customProviders, credentials: [] }
		}
		const known = new Set(allProviders(customProviders).map(({ id }) => id))
		const stored = new Map<string, ProviderSpec>()
		const credentials = yield* listWorkspaceProviderCredentials(registry, workspaceId)
		for (const credential of credentials) {
			const spec = known.has(credential.provider) ? undefined : savedProviderSpec(credential)
			if (spec !== undefined && !stored.has(spec.id)) {
				stored.set(spec.id, spec)
			}
		}
		return {
			providers: stored.size === 0 ? customProviders : [...customProviders, ...stored.values()],
			credentials,
		}
	})

/** The providers a model ID resolves against. */
export const providersForModel = (
	modelId: string,
	customProviders: ReadonlyArray<ProviderSpec>,
	workspaceId: WorkspaceId,
): Effect.Effect<ReadonlyArray<ProviderSpec>> =>
	Effect.map(
		savedProvidersForModel(modelId, customProviders, workspaceId),
		({ providers }) => providers,
	)

/** The saved provider credential a model would use, when its address has no public host. */
export const credentialWithoutPublicHost = (
	modelId: string,
	credentialId: string | undefined,
	credentials: ReadonlyArray<ProviderCredential>,
): ProviderCredential | undefined =>
	credentials.find(
		({ id, provider, base_url }) =>
			modelId.startsWith(`${provider}/`) &&
			(credentialId === undefined || id === credentialId) &&
			base_url !== null &&
			!hasPublicHost(base_url),
	)

/** The address this workspace saved for a provider, among the providers `providersForModel` returned. */
export const savedAddressOf = (
	provider: string,
	providers: ReadonlyArray<ProviderSpec>,
	customProviders: ReadonlyArray<ProviderSpec>,
): StoredProviderAddress | undefined => {
	const spec =
		providers === customProviders
			? undefined
			: providers.slice(customProviders.length).find(({ id }) => id === provider)
	return spec?.baseUrl === undefined
		? undefined
		: { base_url: spec.baseUrl, format: spec.defaultFormat }
}
