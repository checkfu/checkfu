import type { FetchInput } from "@checkfu/sdk/fetch"
import { apiRequest as request, checkfu, isArchived } from "./api.ts"
import { settled } from "./mutation-receipt.ts"

const credentialOf = (vault_id: string) => (credential_id: string) =>
	checkfu.vaults.credentials.retrieve(vault_id, credential_id)

const isStored = (credential: Awaited<ReturnType<typeof checkfu.vaults.credentials.retrieve>>) =>
	credential.custody !== "storing"

export const vaultCredentialWrites = {
	create: async (
		vault_id: string,
		body: FetchInput<"vaults.credentials.create">["body"],
		idempotencyKey: string,
		onAccepted?: () => void,
	) =>
		settled(
			credentialOf(vault_id),
			await request("vaults.credentials.create", { path: { vault_id }, body, idempotencyKey }),
			isStored,
			onAccepted,
		),
	update: async (
		vault_id: string,
		credential_id: string,
		body: FetchInput<"vaults.credentials.update">["body"],
		since: { readonly updated_at: string },
		onAccepted?: () => void,
	) => {
		const requiresStoredToken = typeof body === "object" && body !== null && "auth" in body
		const updatedAt = Date.parse(since.updated_at)
		return settled(
			credentialOf(vault_id),
			await request("vaults.credentials.update", { path: { vault_id, credential_id }, body }),
			(credential) =>
				Date.parse(credential.updated_at) > updatedAt &&
				(!requiresStoredToken || isStored(credential)),
			onAccepted,
		)
	},
	archive: async (vault_id: string, credential_id: string) =>
		settled(
			credentialOf(vault_id),
			await request("vaults.credentials.archive", { path: { vault_id, credential_id } }),
			isArchived,
		),
	delete: (vault_id: string, credential_id: string) =>
		request("vaults.credentials.delete", { path: { vault_id, credential_id } }),
}
