import { makeOAuthCredentials } from "../../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../../src/Connection/OAuthGrantStore.ts"
import type { OAuthTokenPair } from "../../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../../src/Connection/SecretCustody.ts"
import type { CustodySql } from "../../src/Connection/SecretCustody.ts"
import { BEARER_SEND } from "@checkfu/sdk/CredentialTarget"
import { testCustodyEncryption } from "./CustodyDatabase.ts"

export const target = "https://tools.example.test/mcp"
export const profile = {
	server_url: target,
	issuer: "https://auth.example.test",
	resource: target,
	authorization_endpoint: "https://auth.example.test/authorize",
	token_endpoint: "https://auth.example.test/token",
	client_id: "fixture-client",
	client_secret: null,
	client_auth: "none" as const,
}
export const initialTokens: OAuthTokenPair = {
	access_token: "fixture-access-initial",
	refresh_token: "fixture-refresh-initial",
	expires_at: 1000,
	scope: "tools:read",
}
export const rotation = {
	access_token: "fixture-access-rotated",
	refresh_token: "fixture-refresh-rotated",
	token_type: "Bearer",
	expires_in: 3600,
	scope: "tools:read",
}

// Only the authorization server is substituted. State changes and refresh
// dispatch run through the same stores and resolver as the Connection object.
export const openOAuthCustodyFixture = (
	sql: CustodySql,
	options: {
		readonly fetch: typeof fetch
		readonly live?: () => Promise<boolean>
		readonly retain?: (promise: Promise<void>) => void
		readonly now?: () => number
	},
) => {
	const encryption = testCustodyEncryption()
	const custody = makeSecretCustody(
		sql,
		{
			replaced: (id) => grants.replaced(id),
			erased: (id) => grants.erased(id),
			sealed: () => grants.sealed(),
		},
		encryption,
	)
	const grants = makeOAuthGrantStore(sql, custody, encryption)
	const credentials = makeOAuthCredentials(custody, grants, {
		fetch: options.fetch,
		now: options.now ?? (() => 2000),
		live: options.live ?? (async () => true),
		retain: options.retain ?? (() => {}),
	})
	return {
		custody,
		grants,
		credentials,
		authorize: (id: string, tokens = initialTokens) => {
			const stored = custody.put(
				id,
				{
					token: "fixture-pending-marker",
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: [target] },
						send: BEARER_SEND,
					},
				},
				"create",
			)
			if (stored.refused !== null) {
				return false
			}
			const epoch = grants.beginAuthorization(id, profile)
			return epoch !== null && grants.commitAuthorization(id, epoch, tokens)
		},
	}
}
