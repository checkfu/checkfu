import { credentialBinding, matchesBinding } from "@checkfu/sdk/CredentialTarget"
import { CREDENTIAL_LOCKED_MESSAGE } from "./CustodyCipher.ts"
import type { HeldSecret, SecretCustody } from "./SecretCustody.ts"
import type { McpRefusal } from "@checkfu/pi/mcp"

export { APPROVAL_AUTHORIZATION_CHANGED } from "@checkfu/pi/mcp"

export interface CredentialLease {
	readonly held: HeldSecret
	readonly valid: () => boolean
	readonly rejected?: () => void
}

export type CredentialRefusal = McpRefusal & { readonly reconnect?: true }

export type CredentialResolution = CredentialLease | CredentialRefusal

export const credentialRefused = (refused: string, reconnect = false): CredentialRefusal => ({
	refused,
	kind: "authentication",
	...(reconnect ? { reconnect: true as const } : {}),
})

export type CredentialResolver = (
	credentialId: string,
	url: string,
	signal?: AbortSignal,
	expectedAuthorization?: string,
) => Promise<CredentialResolution>

export const staticCredential = (
	custody: Pick<SecretCustody, "read" | "ended"> & {
		readonly locked?: (credentialId: string) => boolean
	},
	credentialId: string,
	url: string,
): CredentialResolution => {
	const held = custody.read(credentialId)
	if (held === null) {
		return credentialRefused(
			custody.ended(credentialId)
				? "The credential or its vault is no longer available."
				: custody.locked?.(credentialId) === true
					? CREDENTIAL_LOCKED_MESSAGE
					: "The credential holds no token. Update it with a token before trying again.",
		)
	}
	if (!matchesBinding(credentialBinding(held.auth), url)) {
		return credentialRefused("This credential is not for this address.")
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
