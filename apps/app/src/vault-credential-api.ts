import {
	vaultsCatalogCredentialsCreate,
	vaultsCredentialsArchive,
	vaultsCredentialsCreate,
	vaultsCredentialsDelete,
	vaultsCredentialsUpdate,
} from "@checkfu/sdk/fetch"
import type { FetchInput } from "@checkfu/sdk/fetch"
import { apiRequest as request } from "./api.ts"

export const vaultCredentialWrites = {
	create: (
		vault_id: string,
		body: FetchInput<"vaults.credentials.create">["body"],
		idempotencyKey: string,
	) => request(vaultsCredentialsCreate, { path: { vault_id }, body, idempotencyKey }),
	createFromCatalog: (
		vault_id: string,
		body: FetchInput<"vaults.catalogCredentials.create">["body"],
		idempotencyKey: string,
	) => request(vaultsCatalogCredentialsCreate, { path: { vault_id }, body, idempotencyKey }),
	update: (
		vault_id: string,
		credential_id: string,
		body: FetchInput<"vaults.credentials.update">["body"],
	) => request(vaultsCredentialsUpdate, { path: { vault_id, credential_id }, body }),
	archive: (vault_id: string, credential_id: string) =>
		request(vaultsCredentialsArchive, { path: { vault_id, credential_id } }),
	delete: (vault_id: string, credential_id: string) =>
		request(vaultsCredentialsDelete, { path: { vault_id, credential_id } }),
}
