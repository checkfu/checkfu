import { CredentialAuth, McpServerUrl } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"

export {
	CredentialAuth,
	CredentialDisplayName,
	CredentialSecret,
	MAX_CREDENTIAL_DISPLAY_NAME_LENGTH,
	MAX_CREDENTIAL_SECRET_LENGTH,
	MAX_MCP_SERVER_URL_LENGTH,
	MAX_VAULT_CREDENTIALS,
	MAX_VAULT_DISPLAY_NAME_LENGTH,
	McpServerUrl,
	NonEmptyString,
	PositiveInt,
	VaultDisplayName,
} from "@checkfu/sdk/Schemas"

export const MAX_CREDENTIAL_AUTH_TEXT_LENGTH = 32_768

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
})
export type OAuthRefreshSettings = typeof OAuthRefreshSettings.Type

export const OAuthCredentialAuth = Schema.Struct({
	type: Schema.Literal("mcp_oauth"),
	mcp_server_url: McpServerUrl,
	// Absent for dashboard-authorized credentials, whose settings live with their grant.
	refresh: Schema.optionalKey(Schema.NullOr(OAuthRefreshSettings)),
})
export type OAuthCredentialAuth = typeof OAuthCredentialAuth.Type

const storedAuthJson = Schema.fromJsonString(Schema.Union([CredentialAuth, OAuthCredentialAuth]))
const encodeAuthJson = Schema.encodeSync(storedAuthJson)
export const decodeStoredCredentialAuth = Schema.decodeOption(storedAuthJson)
export const encodeCredentialAuth = (auth: CredentialAuth | OAuthCredentialAuth) =>
	CredentialAuthText.make(encodeAuthJson(auth))
const exactBearerAuth = (target: string): CredentialAuth => ({
	type: "static_secret",
	scope: { match: "exact", targets: [target] },
	send: { type: "header", name: "Authorization", value: "Bearer {token}" },
})
export const decodeCredentialAuth = (text: string) =>
	Option.map(decodeStoredCredentialAuth(text), (auth) =>
		auth.type === "mcp_oauth" ? exactBearerAuth(auth.mcp_server_url) : auth,
	)

export const RetainedCredentialAuth = Schema.Struct({
	type: Schema.Literal("static_bearer"),
	mcp_server_url: McpServerUrl,
})

export const retainedBearerAuthText = (target: string) =>
	encodeCredentialAuth(exactBearerAuth(target))

export const StoredCredentialAuthText = Schema.Union([
	CredentialAuthText,
	RetainedCredentialAuth,
]).pipe(
	Schema.decodeTo(
		Schema.toType(CredentialAuthText),
		SchemaTransformation.transform({
			decode: (auth) =>
				typeof auth === "string" ? auth : retainedBearerAuthText(auth.mcp_server_url),
			encode: (auth) => auth,
		}),
	),
)
