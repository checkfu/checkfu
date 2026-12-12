import { BEARER_KEY_ROUTE, deriveStoredProvider } from "@checkfu/pi/catalog-providers"
import { allProviders, resolveCatalogModel } from "@checkfu/pi/providers"
import type { ProviderSpec } from "@checkfu/pi/providers"
import type { ProviderCredential, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import {
	ProviderCredentialRegistry,
	listWorkspaceProviderCredentials,
} from "./ProviderCredentialRegistry.ts"

// The credential store sends the key its own way, so the placement here is never used.
const storedProviderSpec = ({ provider, base_url, format }: ProviderCredential) =>
	base_url === null || format === null
		? undefined
		: deriveStoredProvider(provider, { base_url, format, ...BEARER_KEY_ROUTE })?.spec

/**
 * The providers a model ID resolves against. A model no deployment provider serves also
 * resolves against the providers this workspace saved an address for with a key.
 */
export const providersForModel = (
	modelId: string,
	customProviders: ReadonlyArray<ProviderSpec>,
	workspaceId: WorkspaceId,
): Effect.Effect<ReadonlyArray<ProviderSpec>> =>
	Effect.gen(function* () {
		const registry = yield* ProviderCredentialRegistry
		if (registry === null || resolveCatalogModel(modelId, customProviders) !== null) {
			return customProviders
		}
		const known = new Set(allProviders(customProviders).map(({ id }) => id))
		const stored = new Map<string, ProviderSpec>()
		for (const credential of yield* listWorkspaceProviderCredentials(registry, workspaceId)) {
			const spec = known.has(credential.provider) ? undefined : storedProviderSpec(credential)
			if (spec !== undefined && !stored.has(spec.id)) {
				stored.set(spec.id, spec)
			}
		}
		return stored.size === 0 ? customProviders : [...customProviders, ...stored.values()]
	})
