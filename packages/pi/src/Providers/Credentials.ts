import * as Schema from "effect/Schema"
import type { WireFormat } from "./Types.ts"

/** An opaque identifier issued by the host's credential store. */
export const CredentialReference = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(256),
)
export type CredentialReference = typeof CredentialReference.Type

/** The address saved with a credential whose provider is not one the deployment knows. */
export interface StoredProviderAddress {
	readonly base_url: string
	readonly format: WireFormat
}

export interface ProviderCredentials {
	/** Resolves null unless the credential exists and is for this provider. */
	readonly find: (
		id: CredentialReference,
		provider: string,
		signal?: AbortSignal,
	) => Promise<{ readonly stored?: StoredProviderAddress } | null>
	readonly fetch: (id: CredentialReference, provider: string, active: () => boolean) => typeof fetch
}
