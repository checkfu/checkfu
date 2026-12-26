import {
	CredentialSecret,
	OAuthClient,
	OAuthClientId,
	OAuthSignInFailure,
	ResourceMetadata,
	ResourceMetadataPatch,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"

export const OAUTH_CLIENT_REGISTRY = "oauth-clients"

export const StoredOAuthClient = Schema.Struct({
	...Struct.omit(OAuthClient.fields, ["redirect_uri", "last_sign_in_failure"]),
	// A session host of the previous release does not send it.
	last_sign_in_failure: Schema.optionalKey(Schema.NullOr(OAuthSignInFailure)),
})
export type StoredOAuthClient = typeof StoredOAuthClient.Type

export const OAuthClientInput = Schema.Struct({
	service: Schema.String,
	client_id: Schema.String,
	client_secret: Schema.NullOr(CredentialSecret.value),
	settings: Schema.Record(Schema.String, Schema.String),
	scopes: Schema.NullOr(Schema.Array(Schema.String)),
	display_name: Schema.NullOr(Schema.String),
	metadata: ResourceMetadata,
})
export type OAuthClientInput = typeof OAuthClientInput.Type

export const OAuthClientChange = Schema.Struct({
	client_id: Schema.optionalKey(Schema.String),
	client_secret: Schema.optionalKey(Schema.NullOr(CredentialSecret.value)),
	settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	scopes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
	display_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
	metadata: Schema.optionalKey(Schema.NullOr(ResourceMetadataPatch)),
})
export type OAuthClientChange = typeof OAuthClientChange.Type

/** One end user's sign-in from a connect page, held by the vault's connection object until its callback. */
export const ConnectSignIn = Schema.Struct({
	id: Schema.String,
	nonce: Schema.String,
	verifier: Schema.String,
	workspace_id: WorkspaceId,
	service: Schema.String,
	oauth_client_id: OAuthClientId,
	token_hash: Schema.String,
	return_url: Schema.NullOr(Schema.String),
	redirect_uri: Schema.String,
	connect_expires_at: Schema.Int,
	expires_at: Schema.Int,
})
export type ConnectSignIn = typeof ConnectSignIn.Type

/** How one sign-in with a client ended. `updated_at` is the client it used, when that is known. */
export const ConnectSignInOutcome = Schema.Struct({
	failure: Schema.NullOr(OAuthSignInFailure.fields.reason),
	updated_at: Schema.NullOr(Schema.String),
})
export type ConnectSignInOutcome = typeof ConnectSignInOutcome.Type

export const OAuthClientCalls = {
	listOAuthClients: {
		args: Schema.Tuple([
			WorkspaceId,
			Schema.NullOr(Schema.String),
			Schema.Int,
			Schema.NullOr(Schema.String),
		]),
		result: Schema.Struct({
			data: Schema.Array(StoredOAuthClient),
			next_page: Schema.NullOr(Schema.String),
		}),
	},
	getOAuthClient: {
		args: Schema.Tuple([WorkspaceId, OAuthClientId]),
		result: Schema.NullOr(StoredOAuthClient),
	},
	createOAuthClient: {
		args: Schema.Tuple([
			WorkspaceId,
			OAuthClientId,
			OAuthClientInput,
			Schema.NullOr(Schema.String),
		]),
		result: Schema.Union([
			Schema.Struct({ status: Schema.Literal("created"), client: StoredOAuthClient }),
			Schema.Struct({ status: Schema.Literal("replayed"), client: StoredOAuthClient }),
			Schema.Struct({ status: Schema.Literal("service_taken"), holder: OAuthClientId }),
			Schema.Struct({ status: Schema.Literal("reused_key") }),
		]),
	},
	updateOAuthClient: {
		args: Schema.Tuple([WorkspaceId, OAuthClientId, OAuthClientChange]),
		result: Schema.Union([
			Schema.Struct({ status: Schema.Literal("updated"), client: StoredOAuthClient }),
			Schema.Struct({ status: Schema.Literals(["missing", "metadata_limit"]) }),
		]),
	},
	deleteOAuthClient: {
		args: Schema.Tuple([WorkspaceId, OAuthClientId]),
		result: Schema.Boolean,
	},
	/** Erases up to so many of a workspace's clients, deleted ones too, and answers how many went. */
	eraseOAuthClients: {
		args: Schema.Tuple([WorkspaceId, Schema.Int]),
		result: Schema.Int,
	},
	oauthClientForService: {
		args: Schema.Tuple([WorkspaceId, Schema.String]),
		result: Schema.NullOr(
			Schema.Struct({
				client: StoredOAuthClient,
				client_secret: Schema.NullOr(Schema.String),
			}),
		),
	},
	recordConnectSignIn: {
		args: Schema.Tuple([WorkspaceId, OAuthClientId, ConnectSignInOutcome]),
		result: Schema.Void,
	},
	beginConnectSignIn: {
		args: Schema.Tuple([Schema.String, ConnectSignIn]),
		result: Schema.Boolean,
	},
	takeConnectSignIn: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String]),
		result: Schema.NullOr(ConnectSignIn),
	},
} as const
type Calls = typeof OAuthClientCalls
export type OAuthClientRegistryCalls = {
	readonly [Method in keyof Calls]: (
		...args: Calls[Method]["args"]["Type"]
	) => Effect.Effect<Calls[Method]["result"]["Type"]>
}

export const OAuthClientRegistry = Context.Reference<OAuthClientRegistryCalls | null>(
	"@checkfu/api/OAuthClientRegistry",
	{ defaultValue: () => null },
)
