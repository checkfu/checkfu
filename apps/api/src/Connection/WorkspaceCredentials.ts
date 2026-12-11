import * as Effect from "effect/Effect"
import { TenantClient } from "../Tenant/TenantClient.ts"

export type WorkspaceCredential = { readonly vault_id: string; readonly credential_id: string }

export const makeWorkspaceCredentialReader = Effect.gen(function* () {
	const tenants = yield* TenantClient
	return Effect.fnUntraced(function* (workspaceId: string, credentialId: string, vaultId?: string) {
		const tenant = tenants.forTenant(workspaceId)
		const credential = yield* tenant.getCredential(credentialId)
		if (
			credential === null ||
			credential.status !== "active" ||
			credential.workspace_id !== workspaceId ||
			credential.auth_json === "" ||
			(vaultId !== undefined && credential.vault_id !== vaultId)
		) {
			return null
		}
		const vault = yield* tenant.getVault(credential.vault_id)
		return vault !== null && vault.status === "active" && vault.workspace_id === workspaceId
			? { ...credential, auth: credential.auth_json }
			: null
	})
})

export type WorkspaceCredentialCheck = (
	workspaceId: string,
	credential: WorkspaceCredential,
) => Effect.Effect<boolean>

export const makeWorkspaceCredentialCheck = Effect.map(
	makeWorkspaceCredentialReader,
	(read): WorkspaceCredentialCheck =>
		(workspaceId, { vault_id, credential_id }) =>
			Effect.map(read(workspaceId, credential_id, vault_id), (credential) => credential !== null),
)
