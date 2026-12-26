import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import type { CustodyEncryption } from "./CustodyCipher.ts"
import { makeOAuthGrantStore } from "./OAuthGrantStore.ts"
import { refreshAt } from "./OAuthHttp.ts"
import type { OAuthProfile } from "./OAuthGrantStore.ts"
import { makeSecretCustody } from "./SecretCustody.ts"
import type { CustodySql, PutMode, PutOutcome } from "./SecretCustody.ts"

const PrivateText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536))
const ClientAuth = Schema.Literals(["none", "client_secret_basic", "client_secret_post"])
const Scope = Schema.String.check(Schema.isMaxLength(8192))

export const SuppliedOAuthGrant = Schema.Struct({
	server_url: PrivateText,
	access_token: PrivateText,
	expires_at: Schema.NullOr(Schema.Int),
	connect_link: Schema.optionalKey(Schema.Literal(true)),
	refresh: Schema.NullOr(
		Schema.Struct({
			refresh_token: PrivateText,
			token_endpoint: PrivateText,
			client_id: PrivateText,
			client_secret: Schema.NullOr(PrivateText),
			client_auth: ClientAuth,
			scope: Scope,
			resource: Schema.NullOr(PrivateText),
			redirect_uri: Schema.optionalKey(PrivateText),
		}),
	),
})
export type SuppliedOAuthGrant = typeof SuppliedOAuthGrant.Type

export const SuppliedOAuthSummary = Schema.NullOr(
	Schema.Struct({
		expires_at: Schema.NullOr(Schema.Int),
		refresh: Schema.NullOr(
			Schema.Struct({
				token_endpoint: Schema.String,
				client_id: Schema.String,
				client_auth: ClientAuth,
				scope: Schema.String,
				resource: Schema.NullOr(Schema.String),
			}),
		),
	}),
)
export type SuppliedOAuthSummary = typeof SuppliedOAuthSummary.Type

const profileOf = ({ server_url, refresh, connect_link }: SuppliedOAuthGrant): OAuthProfile => {
	const endpoint = refresh?.token_endpoint ?? server_url
	return {
		server_url,
		issuer: new URL(endpoint).origin,
		resource: refresh?.resource ?? null,
		authorization_endpoint: endpoint,
		token_endpoint: endpoint,
		client_id: refresh?.client_id ?? "none",
		client_secret: refresh?.client_secret ?? null,
		client_auth: refresh?.client_auth ?? "none",
		supplied: true,
		...(connect_link === undefined ? {} : { connect_link }),
		...(refresh?.redirect_uri === undefined ? {} : { refresh_redirect_uri: refresh.redirect_uri }),
	}
}

export const supplyOAuthGrant = (
	sql: CustodySql,
	credentialId: string,
	auth: CredentialAuth,
	grant: SuppliedOAuthGrant,
	mode: PutMode,
	options: {
		readonly encryption?: CustodyEncryption
		readonly replaced?: (credentialId: string) => void
		readonly now?: () => number
	} = {},
): PutOutcome =>
	sql.transaction(() => {
		const flat: CustodySql = { exec: sql.exec, transaction: (run) => run() }
		const secrets = makeSecretCustody(
			flat,
			{
				replaced: (id) => {
					grants.replaced(id)
					options.replaced?.(id)
				},
				erased: () => {},
				sealed: () => {},
			},
			options.encryption,
		)
		const grants = makeOAuthGrantStore(flat, secrets, options.encryption)
		const retried = mode === "create" && secrets.read(credentialId) !== null
		const outcome = secrets.put(credentialId, { auth, token: crypto.randomUUID() }, mode)
		if (outcome.refused !== null || retried) {
			return outcome
		}
		const epoch = grants.beginAuthorization(credentialId, profileOf(grant))
		if (
			epoch === null ||
			!grants.commitAuthorization(credentialId, epoch, {
				access_token: grant.access_token,
				refresh_token: grant.refresh?.refresh_token ?? null,
				expires_at: grant.expires_at,
				refresh_at: refreshAt((options.now ?? Date.now)(), grant.expires_at),
				scope: grant.refresh?.scope ?? "",
			})
		) {
			throw new Error("The OAuth tokens could not be stored.")
		}
		return outcome
	})

export const suppliedOAuthSummary = (
	read: ReturnType<ReturnType<typeof makeOAuthGrantStore>["read"]>,
): SuppliedOAuthSummary => {
	const grant = read.type === "held" ? read.grant : null
	const profile = grant?.profile ?? null
	if (grant === null || profile === null) {
		return null
	}
	return {
		expires_at: grant.expires_at,
		refresh:
			grant.refresh_token === null
				? null
				: {
						token_endpoint: profile.token_endpoint,
						client_id: profile.client_id,
						client_auth: profile.client_auth,
						scope: grant.scope,
						resource: profile.resource,
					},
	}
}
