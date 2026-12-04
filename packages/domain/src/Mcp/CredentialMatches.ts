export interface VaultCredentialClaim {
	readonly credential_id: string
	readonly mcp_server_url: string
}

export const matchVaultCredentials = (
	vaults: ReadonlyMap<string, ReadonlyArray<VaultCredentialClaim>>,
	serverUrl: string,
) =>
	new Map(
		[...vaults].flatMap(([vaultId, claims]) =>
			claims
				.filter((claim) => claim.mcp_server_url === serverUrl)
				.map((claim) => [claim.credential_id, vaultId] as const),
		),
	)
