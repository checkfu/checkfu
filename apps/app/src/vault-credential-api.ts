import type { FetchInput } from "./dashboard-fetch.ts"
import { apiRequest as request } from "./api.ts"

export const vaultCredentialWrites = {
	create: (
		vault_id: string,
		body: FetchInput<"vaults.credentials.create">["body"],
		idempotencyKey: string,
	) => request("vaults.credentials.create", { path: { vault_id }, body, idempotencyKey }),
	createFromCatalog: (
		vault_id: string,
		body: FetchInput<"vaults.catalogCredentials.create">["body"],
		idempotencyKey: string,
	) => request("vaults.catalogCredentials.create", { path: { vault_id }, body, idempotencyKey }),
	update: (
		vault_id: string,
		credential_id: string,
		body: FetchInput<"vaults.credentials.update">["body"],
	) => request("vaults.credentials.update", { path: { vault_id, credential_id }, body }),
	archive: (vault_id: string, credential_id: string) =>
		request("vaults.credentials.archive", { path: { vault_id, credential_id } }),
	delete: (vault_id: string, credential_id: string) =>
		request("vaults.credentials.delete", { path: { vault_id, credential_id } }),
}
