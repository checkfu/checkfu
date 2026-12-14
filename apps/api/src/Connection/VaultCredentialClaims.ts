import type { CredentialRequest } from "@checkfu/domain/Mcp"
import { credentialUrlClaimId, decodeStoredCredentialAuth } from "@checkfu/domain/Vault"
import { scopedCredentialAuth } from "@checkfu/sdk/CredentialRepresentation"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { TenantClientService } from "../Tenant/TenantClient.ts"

type VaultClaims = CredentialRequest["vaults"][number]

/** What an active vault of the workspace holds for these MCP server URLs and, when asked, for APIs. Null for any other vault. */
export const vaultCredentialClaims: (
	tenant: ReturnType<TenantClientService["forTenant"]>,
	workspaceId: string,
	vaultId: string,
	urls: ReadonlyArray<string>,
	apis: boolean,
) => Effect.Effect<VaultClaims | null> = Effect.fnUntraced(
	function* (tenant, workspaceId, vaultId, urls, apis): Effect.fn.Return<VaultClaims | null> {
		const vault = yield* tenant.getVault(vaultId)
		if (vault === null || vault.status !== "active" || vault.workspace_id !== workspaceId) {
			return null
		}
		const holders = yield* Effect.forEach(
			urls,
			(mcp_server_url) =>
				credentialUrlClaimId(vaultId, mcp_server_url).pipe(
					Effect.flatMap((claim) => tenant.getActiveCredentialByUrlClaim(claim)),
					Effect.map((held) => ({ credential_id: held?.id ?? "", mcp_server_url })),
				),
			{ concurrency: 8 },
		)
		const active = apis ? yield* tenant.listActiveCredentialsInVault(vaultId) : []
		return {
			id: vaultId,
			credentials: holders.filter((entry) => entry.credential_id !== ""),
			scoped: active.flatMap((credential) => {
				const stored = Option.getOrNull(decodeStoredCredentialAuth(credential.auth_json))
				return credential.workspace_id !== workspaceId ||
					stored === null ||
					stored.type === "environment_variable"
					? []
					: [{ credential_id: credential.id, ...scopedCredentialAuth(stored).scope }]
			}),
		}
	},
)
