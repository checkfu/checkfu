import { CredentialAuth, McpServerUrl } from "@checkfu/sdk/Schemas"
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

const credentialAuthJson = Schema.fromJsonString(CredentialAuth)
const encodeAuthJson = Schema.encodeSync(credentialAuthJson)
export const encodeCredentialAuth = (auth: CredentialAuth) =>
	CredentialAuthText.make(encodeAuthJson(auth))
export const decodeCredentialAuth = Schema.decodeOption(credentialAuthJson)

export const RetainedCredentialAuth = Schema.Struct({
	type: Schema.Literal("static_bearer"),
	mcp_server_url: McpServerUrl,
})

export const retainedBearerAuthText = (target: string) =>
	encodeCredentialAuth({
		type: "static_secret",
		scope: { match: "exact", targets: [target] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	})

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
