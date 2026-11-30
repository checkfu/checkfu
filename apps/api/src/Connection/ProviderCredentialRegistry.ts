import type {
	ProviderCredential,
	ProviderCredentialId,
	ProviderCredentialProvider,
} from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"

export const PROVIDER_CREDENTIAL_REGISTRY = "model-provider-credentials"
export const MODEL_PROVIDER_HEADER = "x-checkfu-model-provider"

export type ProviderCredentialAdminCalls = {
	readonly listProviderCredentials: () => Effect.Effect<ReadonlyArray<ProviderCredential>>
	readonly getProviderCredential: (
		id: ProviderCredentialId,
	) => Effect.Effect<ProviderCredential | null>
	readonly createProviderCredential: (
		id: ProviderCredentialId,
		provider: ProviderCredentialProvider,
		name: string,
		secret: string,
	) => Effect.Effect<ProviderCredential | null>
	readonly revokeProviderCredential: (id: ProviderCredentialId) => Effect.Effect<void>
}

export const ProviderCredentialRegistry = Context.Reference<ProviderCredentialAdminCalls | null>(
	"@checkfu/api/ProviderCredentialRegistry",
	{ defaultValue: () => null },
)
