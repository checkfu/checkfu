import {
	CredentialAuth,
	MachineCredentialEnv,
	McpServerUrl,
	NonEmptyString,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { hash } from "fast-sha256"

export const CredentialUrlClaimId = NonEmptyString.pipe(Schema.brand("CredentialUrlClaimId"))
export type CredentialUrlClaimId = typeof CredentialUrlClaimId.Type

export const credentialUrlClaimIdSync = (vaultId: string, mcpServerUrl: string) =>
	CredentialUrlClaimId.make(
		`${vaultId}/${Hex.encode(hash(new TextEncoder().encode(mcpServerUrl)))}`,
	)

export const credentialUrlClaimId = (vaultId: string, mcpServerUrl: string) =>
	Effect.sync(() => credentialUrlClaimIdSync(vaultId, mcpServerUrl))

export const credentialClaimId = (vaultId: string, credentialId: string, auth: CredentialAuth) =>
	auth.scope.match === "exact"
		? credentialUrlClaimId(vaultId, auth.scope.targets[0])
		: Effect.succeed(CredentialUrlClaimId.make(`${vaultId}/credential/${credentialId}`))

export {
	CredentialAuth,
	CredentialSecret,
	MAX_MCP_SERVER_URL_LENGTH,
	MAX_VAULT_CREDENTIALS,
} from "@checkfu/sdk/Schemas"

const MAX_CREDENTIAL_AUTH_TEXT_LENGTH = 32_768

export const CredentialAuthText = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_CREDENTIAL_AUTH_TEXT_LENGTH),
).pipe(Schema.brand("CredentialAuthText"))

export const OAuthRefreshSettings = Schema.Struct({
	token_endpoint: Schema.String,
	client_id: Schema.String,
	token_endpoint_auth: Schema.Literals(["none", "client_secret_basic", "client_secret_post"]),
	scope: Schema.NullOr(Schema.String),
	resource: Schema.NullOr(Schema.String),
	// The authorization callback, kept only for services that want it repeated on refresh.
	redirect_uri: Schema.optionalKey(Schema.String),
})
export type OAuthRefreshSettings = typeof OAuthRefreshSettings.Type

export const OAuthCredentialAuth = Schema.Struct({
	type: Schema.Literal("mcp_oauth"),
	mcp_server_url: McpServerUrl,
	// Absent for dashboard-authorized credentials, whose settings live with their grant.
	refresh: Schema.optionalKey(Schema.NullOr(OAuthRefreshSettings)),
})
export type OAuthCredentialAuth = typeof OAuthCredentialAuth.Type

export const ApiOAuthCredentialAuth = Schema.Struct({
	type: Schema.Literal("api_oauth"),
	scope: CredentialAuth.fields.scope.members[1],
	send: CredentialAuth.fields.send,
	// Absent for dashboard-authorized credentials, whose settings live with their grant.
	refresh: Schema.optionalKey(Schema.NullOr(OAuthRefreshSettings)),
})
export type ApiOAuthCredentialAuth = typeof ApiOAuthCredentialAuth.Type

export const EnvironmentVariableCredentialAuth = Schema.Struct({
	type: Schema.Literal("environment_variable"),
	name: MachineCredentialEnv,
	allowed_hosts: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
	send: CredentialAuth.fields.send,
})
export type EnvironmentVariableCredentialAuth = typeof EnvironmentVariableCredentialAuth.Type

type StoredCredentialAuth =
	| CredentialAuth
	| OAuthCredentialAuth
	| ApiOAuthCredentialAuth
	| EnvironmentVariableCredentialAuth

const storedAuthJson = Schema.fromJsonString(
	Schema.Union([
		CredentialAuth,
		OAuthCredentialAuth,
		ApiOAuthCredentialAuth,
		EnvironmentVariableCredentialAuth,
	]),
)
const encodeAuthJson = Schema.encodeSync(storedAuthJson)
export const decodeStoredCredentialAuth = Schema.decodeOption(storedAuthJson)
export const encodeCredentialAuth = (auth: StoredCredentialAuth) =>
	CredentialAuthText.make(encodeAuthJson(auth))
const exactBearerAuth = (target: string): CredentialAuth => ({
	type: "static_secret",
	scope: { match: "exact", targets: [target] },
	send: { type: "header", name: "Authorization", value: "Bearer {token}" },
})
const bindingOf = (auth: StoredCredentialAuth): CredentialAuth => {
	switch (auth.type) {
		case "mcp_oauth":
			return exactBearerAuth(auth.mcp_server_url)
		case "api_oauth":
			return { type: "static_secret", scope: auth.scope, send: auth.send }
		case "environment_variable":
			return {
				type: "static_secret",
				scope: { match: "prefix", targets: auth.allowed_hosts.map((host) => `https://${host}/`) },
				send: auth.send,
			}
		default:
			return auth
	}
}
export const decodeCredentialAuth = (text: string): Option.Option<CredentialAuth> =>
	Option.map(decodeStoredCredentialAuth(text), bindingOf)

/** Whether two credentials are sent to the same targets, matched the same way. */
export const sameCredentialScope = (one: CredentialAuth, other: CredentialAuth) =>
	one.scope.match === other.scope.match &&
	one.scope.targets.length === other.scope.targets.length &&
	one.scope.targets.every((target, index) => target === other.scope.targets[index])

/** Whether two stored authorizations are of one type and scope, whatever they send or refresh with. */
export const sameCredentialTypeAndScope = (one: string, other: string) => {
	const first = Option.getOrNull(decodeStoredCredentialAuth(one))
	const second = Option.getOrNull(decodeStoredCredentialAuth(other))
	return (
		first !== null &&
		second !== null &&
		first.type === second.type &&
		sameCredentialScope(bindingOf(first), bindingOf(second))
	)
}

/** Whether two stored authorizations are the same in every field, refresh settings included. */
export const sameStoredAuth = (one: string, other: string) => {
	const first = Option.getOrNull(decodeStoredCredentialAuth(one))
	const second = Option.getOrNull(decodeStoredCredentialAuth(other))
	return (
		first !== null &&
		second !== null &&
		encodeCredentialAuth(first) === encodeCredentialAuth(second)
	)
}
