import { credentialBinding, matchesBinding } from "@checkfu/sdk/CredentialTarget"
import * as Schema from "effect/Schema"
import type { HeldSecret, SecretCustody } from "./SecretCustody.ts"

export const APPROVAL_AUTHORIZATION_CHANGED =
	"The authorization has changed. Request a new approval before calling this tool."

export const ToolAuthorization = Schema.Struct({
	vaultId: Schema.String,
	credentialId: Schema.String,
	url: Schema.String,
	generation: Schema.String,
})
export type ToolAuthorization = typeof ToolAuthorization.Type

export interface CredentialLease {
	readonly held: HeldSecret
	readonly valid: () => boolean
	readonly rejected?: () => void
}

export type CredentialResolution = CredentialLease | { readonly refused: string }

export type CredentialResolver = (
	credentialId: string,
	url: string,
	signal?: AbortSignal,
	expectedAuthorization?: string,
) => Promise<CredentialResolution>

export const staticCredential = (
	custody: Pick<SecretCustody, "read" | "ended">,
	credentialId: string,
	url: string,
): CredentialResolution => {
	const held = custody.read(credentialId)
	if (held === null) {
		return {
			refused: custody.ended(credentialId)
				? "The credential or its vault is no longer available."
				: "The credential holds no token. Update it with a token before trying again.",
		}
	}
	if (!matchesBinding(credentialBinding(held.auth), url)) {
		return { refused: "This credential is not for this address." }
	}
	const auth = JSON.stringify(held.auth)
	return {
		held,
		valid: () => {
			const current = custody.read(credentialId)
			return (
				current !== null && current.token === held.token && JSON.stringify(current.auth) === auth
			)
		},
	}
}
