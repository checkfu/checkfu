import { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { OAuthFailureReason } from "./OAuthRefreshOutcome.ts"

const Text = Schema.String.check(Schema.isMaxLength(65_536))
const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
const SetupFields = {
	attempt: Id,
	nonce: Text,
	state: Text,
	browser: Text,
	origin: Text,
	scope: Text,
	client: Schema.optionalKey(Schema.Struct({ id: Text, secret: Schema.NullOr(Text) })),
}
export const ApiAuthorization = Schema.Struct({
	authorization_endpoint: Text,
	token_endpoint: Text,
	client_auth: Schema.NullOr(
		Schema.Literals(["none", "client_secret_basic", "client_secret_post"]),
	),
	scope: Text,
	params: Schema.Record(Schema.String, Text),
	scope_separator: Schema.optionalKey(Schema.Literal(",")),
	refresh_redirect: Schema.optionalKey(Schema.Literal(true)),
})
export type ApiAuthorization = typeof ApiAuthorization.Type
export const OAuthConnectionStart = Schema.Struct({
	...SetupFields,
	credential: Id,
	auth: CredentialAuth,
	api: Schema.optionalKey(ApiAuthorization),
})
export type OAuthConnectionStart = typeof OAuthConnectionStart.Type
const StartFields = {
	...SetupFields,
	vault_id: Id,
	credential_id: Schema.NullOr(Id),
	display_name: Schema.NullOr(Text),
}
export const OAuthStartRequest = Schema.Union([
	Schema.Struct({ ...StartFields, server_url: Text }),
	Schema.Struct({
		...StartFields,
		service: Id,
		settings: Schema.Record(Schema.String, Text),
	}),
])
export type OAuthStartRequest = typeof OAuthStartRequest.Type
const failureCodes = ["unavailable", "changed", "client_required", "reconnect", "failed"] as const
const Failure = Schema.Literals(failureCodes)
const Redirect = Schema.Struct({ type: Schema.Literal("redirect"), url: Text })
const Refused = { type: Schema.Literal("refused"), reason: Failure }
export const OAuthOwnerResult = Schema.Union([
	Redirect,
	Schema.Struct({ type: Schema.Literal("connected") }),
	Schema.Struct(Refused),
])
export type OAuthOwnerResult = typeof OAuthOwnerResult.Type
const OAuthConnectionStartResult = Schema.Union([
	Redirect,
	Schema.Struct({ ...Refused, redirect_uri: Schema.optionalKey(Text) }),
])
export type OAuthConnectionStartResult = typeof OAuthConnectionStartResult.Type
export const OAuthStartResult = Schema.Union([
	Schema.Struct({ type: Schema.Literal("redirect"), url: Text, credential_id: Id }),
	Schema.Struct({
		type: Schema.Literal("refused"),
		reason: Schema.Literals([...failureCodes, "already_exists", "invalid_server"]),
		credential_id: Schema.NullOr(Id),
		redirect_uri: Schema.optionalKey(Text),
	}),
])
export type OAuthStartResult = typeof OAuthStartResult.Type
export const OAuthStatus = Schema.Struct({
	state: Schema.Literals([
		"static",
		"authorizing",
		"connected",
		"refreshing",
		"reconnect",
		"unavailable",
	]),
	expires_at: Schema.NullOr(Schema.Int),
	issuer: Schema.NullOr(Text),
	server_url: Schema.NullOr(Text),
	reason: Schema.optionalKey(OAuthFailureReason),
})
export type OAuthStatus = typeof OAuthStatus.Type
const OwnerOAuthStatus = Schema.Struct({
	...OAuthStatus.fields,
	managed_by: Schema.optionalKey(Schema.Literal("api")),
})
export type OwnerOAuthStatus = typeof OwnerOAuthStatus.Type

export const OAuthApiCalls = {
	startMcpAuthorization: { args: Schema.Tuple([OAuthStartRequest]), result: OAuthStartResult },
	stageMcpAuthorization: {
		args: Schema.Tuple([Id, Id, Text, Text, Schema.NullOr(Text), Schema.NullOr(Text), Text]),
		result: Schema.Boolean,
	},
	confirmMcpAuthorization: { args: Schema.Tuple([Id, Id, Text, Text]), result: OAuthOwnerResult },
	mcpAuthorizationStatus: { args: Schema.Tuple([Id, Id]), result: OwnerOAuthStatus },
} as const

export const OAuthHarnessCalls = {
	startMcpAuthorization: {
		args: Schema.Tuple([Id, OAuthConnectionStart]),
		result: OAuthConnectionStartResult,
	},
	stageMcpAuthorization: {
		args: Schema.Tuple([Id, Id, Text, Text, Schema.NullOr(Text), Schema.NullOr(Text), Text]),
		result: Schema.Boolean,
	},
	confirmMcpAuthorization: { args: Schema.Tuple([Id, Id, Text, Text]), result: OAuthOwnerResult },
	mcpAuthorizationStatus: { args: Schema.Tuple([Id, Id]), result: OAuthStatus },
} as const
