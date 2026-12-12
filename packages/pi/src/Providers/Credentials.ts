import * as Schema from "effect/Schema"

/** An opaque identifier issued by the host's credential store. */
export const CredentialReference = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(256),
)
export type CredentialReference = typeof CredentialReference.Type

export interface ProviderCredentials {
	readonly has: (
		id: CredentialReference,
		provider: string,
		signal?: AbortSignal,
	) => Promise<boolean>
	readonly fetch: (id: CredentialReference, provider: string, active: () => boolean) => typeof fetch
}
