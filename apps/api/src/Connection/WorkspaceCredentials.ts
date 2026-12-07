import { Credential } from "@checkfu/domain/Vault/Credential.aggregate"
import { CredentialId } from "@checkfu/domain/Vault/Credential.id"
import { Vault } from "@checkfu/domain/Vault/Vault.aggregate"
import { VaultId } from "@checkfu/domain/Vault/Vault.id"
import * as Effect from "effect/Effect"

export type WorkspaceCredential = { readonly vault_id: string; readonly credential_id: string }

export const makeWorkspaceCredentialReader = Effect.gen(function* () {
	const credentials = yield* Credential
	const vaults = yield* Vault
	return Effect.fnUntraced(function* (workspaceId: string, credentialId: string, vaultId?: string) {
		const credential = yield* credentials.get(CredentialId.make(credentialId))
		if (
			credential.status !== "active" ||
			credential.workspace_id !== workspaceId ||
			credential.auth === "" ||
			(vaultId !== undefined && credential.vault_id !== vaultId)
		) {
			return null
		}
		const vault = yield* vaults.get(VaultId.make(credential.vault_id))
		return vault.status === "active" && vault.workspace_id === workspaceId ? credential : null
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
