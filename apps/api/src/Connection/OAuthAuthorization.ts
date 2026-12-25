import { mcpAuthorizationOptions } from "@checkfu/integrations/mcp-authorization"
import * as Schema from "effect/Schema"
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/client"
import {
	acceptJson,
	grantedScopes,
	issuerKey,
	oauthEndpoint,
	oauthFetch,
	oauthScopes,
	readableTokens,
	refreshAt,
} from "./OAuthHttp.ts"
import type { OAuthProfile, OAuthTokenPair } from "./OAuthGrantStore.ts"
import type { ApiAuthorization } from "./OAuthCalls.ts"

export class OAuthClientRequired extends Schema.TaggedError<
	OAuthClientRequired,
	{ readonly brand: unique symbol }
>()("OAuthClientRequired", { redirect: Schema.String }) {}

export interface PreparedOAuthAuthorization {
	readonly profile: OAuthProfile
	readonly scope: string
	readonly issParameterSupported: boolean
	readonly redirect: string
}

export const oauthRedirect = async (
	origin: string,
	issuer: string,
	identifiesIssuer: boolean,
): Promise<string> => {
	if (identifiesIssuer) {
		return origin + "/connections/callback"
	}
	return origin + "/connections/callback/" + (await issuerKey(issuer))
}

const clientInformation = (profile: OAuthProfile): OAuthClientInformationMixed => ({
	client_id: profile.client_id,
	token_endpoint_auth_method: profile.client_auth,
	...(profile.client_secret === null ? {} : { client_secret: profile.client_secret }),
})
const metadataOf = (prepared: PreparedOAuthAuthorization) => ({
	issuer: prepared.profile.issuer,
	authorization_endpoint: prepared.profile.authorization_endpoint,
	token_endpoint: prepared.profile.token_endpoint,
	response_types_supported: ["code"],
	code_challenge_methods_supported: ["S256"],
	token_endpoint_auth_methods_supported: [prepared.profile.client_auth],
	authorization_response_iss_parameter_supported: prepared.issParameterSupported,
})

export const prepareOAuthAuthorization = async (settings: {
	readonly server: string
	readonly origin: string
	readonly scope: string
	readonly client?: { readonly id: string; readonly secret: string | null }
	readonly fetch: typeof fetch
	readonly signal?: AbortSignal
}): Promise<PreparedOAuthAuthorization> => {
	const server = oauthEndpoint(settings.server)
	const origin = oauthEndpoint(settings.origin)
	if (origin.href !== origin.origin + "/") {
		throw new Error("The dashboard origin is invalid.")
	}
	const sdk = await import("@modelcontextprotocol/client")
	const send = oauthFetch(settings.fetch, settings.signal)
	// Discovery requests name the metadata URL and required permissions without
	// executing a user tool or sending a credential.
	const challenged = await settings
		.fetch(server, {
			method: "POST",
			headers: {
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: "authorization-discovery",
				method: "server/discover",
			}),
			redirect: "manual",
			signal:
				settings.signal === undefined
					? AbortSignal.timeout(10_000)
					: AbortSignal.any([settings.signal, AbortSignal.timeout(10_000)]),
		})
		.catch(() => null)
	const challenge = challenged?.status === 401 ? sdk.extractWWWAuthenticateParams(challenged) : {}
	void challenged?.body?.cancel().catch(() => undefined)
	const resourceMetadataUrl =
		challenge.resourceMetadataUrl === undefined
			? undefined
			: oauthEndpoint(challenge.resourceMetadataUrl.href)
	const discovered = await sdk
		.discoverOAuthServerInfo(server, {
			fetchFn: send,
			...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }),
		})
		.catch((error: unknown) => {
			if (error instanceof SyntaxError) {
				throw new Error("The MCP server returned invalid OAuth metadata.")
			}
			throw error
		})
	const metadata = discovered.authorizationServerMetadata
	if (
		metadata === undefined ||
		typeof metadata.issuer !== "string" ||
		typeof metadata.authorization_endpoint !== "string" ||
		typeof metadata.token_endpoint !== "string" ||
		!metadata.response_types_supported.includes("code") ||
		!metadata.code_challenge_methods_supported?.includes("S256")
	) {
		throw new Error("The server does not advertise authorization code support with PKCE.")
	}
	const issuer = oauthEndpoint(metadata.issuer)
	if (issuer.search !== "") {
		throw new Error("The authorization server issuer is invalid.")
	}
	// RFC 9700's redirect binding is the fallback when an issuer does not
	// identify its authorization responses. The receiver checks this exact URI.
	const issParameterSupported = metadata.authorization_response_iss_parameter_supported === true
	const redirect = await oauthRedirect(origin.origin, metadata.issuer, issParameterSupported)
	const metadataPath = issParameterSupported
		? "/.well-known/oauth-client"
		: "/.well-known/oauth-client/" + redirect.slice(redirect.lastIndexOf("/") + 1)
	const resource = oauthEndpoint(discovered.resourceMetadata?.resource ?? server.href)
	if (!sdk.checkResourceAllowed({ requestedResource: server, configuredResource: resource })) {
		throw new Error("The advertised resource does not contain this MCP server.")
	}
	const authorization = oauthEndpoint(metadata.authorization_endpoint)
	const endpoint = oauthEndpoint(metadata.token_endpoint)
	const requested = new Set(
		oauthScopes(
			settings.scope !== ""
				? settings.scope
				: (challenge.scope ?? discovered.resourceMetadata?.scopes_supported?.join(" ") ?? ""),
		),
	)
	if (metadata.scopes_supported?.includes("offline_access")) {
		requested.add("offline_access")
	}
	const scope = [...requested].join(" ")
	let client: OAuthClientInformationMixed
	if (settings.client !== undefined) {
		client = {
			client_id: settings.client.id,
			...(settings.client.secret === null ? {} : { client_secret: settings.client.secret }),
		}
	} else if (metadata.client_id_metadata_document_supported === true) {
		client = {
			client_id: origin.origin + metadataPath,
			token_endpoint_auth_method: "none",
		}
	} else if (typeof metadata.registration_endpoint === "string") {
		oauthEndpoint(metadata.registration_endpoint)
		const methods = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"]
		const method = methods.includes("none")
			? "none"
			: methods.includes("client_secret_basic")
				? "client_secret_basic"
				: "client_secret_post"
		const registered = await sdk.registerClient(issuer, {
			metadata,
			clientMetadata: sdk.resolveClientMetadata({
				redirectUrl: redirect,
				clientMetadata: {
					redirect_uris: [redirect],
					client_name: "Agent workspace",
					token_endpoint_auth_method: method,
				},
			}),
			scope,
			fetchFn: send,
		})
		if (!registered.redirect_uris.includes(redirect)) {
			throw new Error("The server did not register the dashboard callback.")
		}
		client = registered
	} else {
		throw new OAuthClientRequired({ redirect })
	}
	const auth = sdk.selectClientAuthMethod(
		client,
		metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"],
	)
	if (auth !== "none" && auth !== "client_secret_basic" && auth !== "client_secret_post") {
		throw new Error("This server requires an unsupported client authentication method.")
	}
	return {
		profile: {
			server_url: server.href,
			issuer: metadata.issuer,
			resource: resource.href,
			authorization_endpoint: authorization.href,
			token_endpoint: endpoint.href,
			client_id: client.client_id,
			client_secret: client.client_secret ?? null,
			client_auth: auth,
		},
		scope,
		issParameterSupported,
		redirect,
	}
}

export const prepareApiAuthorization = async (settings: {
	readonly target: string
	readonly origin: string
	readonly api: ApiAuthorization
	readonly client?: { readonly id: string; readonly secret: string | null }
}): Promise<PreparedOAuthAuthorization> => {
	const origin = oauthEndpoint(settings.origin)
	if (origin.href !== origin.origin + "/") {
		throw new Error("The dashboard origin is invalid.")
	}
	const authorization = oauthEndpoint(settings.api.authorization_endpoint)
	const endpoint = oauthEndpoint(settings.api.token_endpoint)
	const issuer = authorization.origin
	const redirect = await oauthRedirect(origin.origin, issuer, false)
	const clientAuth =
		settings.api.client_auth ?? (settings.client?.secret ? "client_secret_basic" : "none")
	if (settings.client === undefined || (clientAuth !== "none" && settings.client.secret === null)) {
		throw new OAuthClientRequired({ redirect })
	}
	return {
		profile: {
			server_url: oauthEndpoint(settings.target).href,
			issuer,
			resource: null,
			authorization_endpoint: authorization.href,
			token_endpoint: endpoint.href,
			client_id: settings.client.id,
			client_secret: clientAuth === "none" ? null : settings.client.secret,
			client_auth: clientAuth,
			...(settings.api.scope_separator === undefined
				? {}
				: { scope_separator: settings.api.scope_separator }),
			...(settings.api.refresh_redirect === true ? { refresh_redirect_uri: redirect } : {}),
		},
		scope: oauthScopes(settings.api.scope).join(" "),
		issParameterSupported: false,
		redirect,
	}
}

export const startOAuthAuthorization = async (
	prepared: PreparedOAuthAuthorization,
	state: string,
	redirect: string,
	params: Readonly<Record<string, string>> = {},
) => {
	if (redirect !== prepared.redirect) {
		throw new Error("The authorization callback changed.")
	}
	const { startAuthorization } = await import("@modelcontextprotocol/client")
	const start = await startAuthorization(prepared.profile.issuer, {
		metadata: metadataOf(prepared),
		clientInformation: clientInformation(prepared.profile),
		redirectUrl: redirect,
		scope: prepared.scope,
		state,
		...(prepared.profile.resource === null ? {} : { resource: prepared.profile.resource }),
	})
	const options = mcpAuthorizationOptions(
		prepared.profile.server_url,
		prepared.profile.issuer,
		prepared.profile.authorization_endpoint,
	)
	const scope = start.authorizationUrl.searchParams.get("scope")
	if (scope !== null && prepared.profile.scope_separator !== undefined) {
		start.authorizationUrl.searchParams.set(
			"scope",
			oauthScopes(scope).join(prepared.profile.scope_separator),
		)
	}
	for (const [key, value] of Object.entries({ ...params, ...options })) {
		if (!start.authorizationUrl.searchParams.has(key)) {
			start.authorizationUrl.searchParams.set(key, value)
		}
	}
	return start
}

export const exchangeOAuthCode = async (
	prepared: PreparedOAuthAuthorization,
	request: {
		readonly code: string
		readonly verifier: string
		readonly redirect: string
		readonly issuer: string | undefined
	},
	options: {
		readonly fetch: typeof fetch
		readonly signal: AbortSignal
		readonly now: () => number
		readonly mayDispatch: () => Promise<boolean>
	},
): Promise<OAuthTokenPair> => {
	if (request.redirect !== prepared.redirect) {
		throw new Error("The authorization callback changed.")
	}
	const { exchangeAuthorization } = await import("@modelcontextprotocol/client")
	const send = oauthFetch(options.fetch, options.signal)
	let dispatched = false
	let sentAt = options.now()
	const tokens = await exchangeAuthorization(prepared.profile.issuer, {
		metadata: metadataOf(prepared),
		clientInformation: clientInformation(prepared.profile),
		authorizationCode: request.code,
		codeVerifier: request.verifier,
		redirectUri: request.redirect,
		...(request.issuer === undefined ? {} : { iss: request.issuer }),
		...(prepared.profile.resource === null ? {} : { resource: prepared.profile.resource }),
		fetchFn: async (input, init) => {
			const url = oauthEndpoint(
				typeof input === "object" && "url" in input && typeof input.url === "string"
					? input.url
					: String(input),
			)
			if (
				url.href !== prepared.profile.token_endpoint ||
				dispatched ||
				!(await options.mayDispatch())
			) {
				throw new Error("The connection changed before its code exchange.")
			}
			options.signal.throwIfAborted()
			dispatched = true
			sentAt = options.now()
			const response = await send(input, acceptJson(init))
			return response.ok ? readableTokens(response) : response
		},
	})
	const granted = grantedScopes(tokens.scope ?? prepared.scope, prepared.profile)
	const approved = new Set(oauthScopes(prepared.scope))
	if (
		tokens.token_type.toLowerCase() !== "bearer" ||
		(approved.size !== 0 && granted.some((scope) => !approved.has(scope)))
	) {
		throw new Error("The authorization server changed the approved grant.")
	}
	const expires =
		tokens.expires_in === undefined ? null : Math.floor(sentAt + tokens.expires_in * 1000)
	if (expires !== null && (!Number.isSafeInteger(expires) || expires <= sentAt)) {
		throw new Error("The authorization server returned an unusable expiry.")
	}
	return {
		access_token: tokens.access_token,
		refresh_token: tokens.refresh_token ?? null,
		expires_at: expires,
		refresh_at: refreshAt(sentAt, expires),
		scope: granted.join(" "),
	}
}
