import { VaultId } from "@checkfu/domain/Vault"
import type { OAuthSignInFailure } from "@checkfu/sdk/Schemas"
import * as Data from "effect/Data"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { signToken, verifyToken } from "../Session/SessionToken.ts"
import type { ApiSignIn } from "./ApiOAuthSignIn.ts"
import { acceptJson, oauthEndpoint, oauthFetch } from "./OAuthHttp.ts"
import { tokenAnswer } from "./TokenResponse.ts"

const STATE_PREFIX = "cns_st_"
export const CONNECT_SIGN_IN_TTL_MS = 10 * 60 * 1000

const ConnectState = Schema.Struct({
	typ: Schema.Literal("connect_sign_in"),
	attempt: Schema.String,
	vault_id: VaultId,
	service: Schema.String,
	nonce: Schema.String,
	token: Schema.String,
	/** Hash of the value held by the browser that started the sign-in. */
	browser: Schema.String,
	exp: Schema.Finite,
})
export type ConnectState = typeof ConnectState.Type
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(ConnectState))

const random = (bytes = 32) => Base64Url.encode(crypto.getRandomValues(new Uint8Array(bytes)))
const sha256 = async (text: string) =>
	Base64Url.encode(
		new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
	)

export const connectTokenHash = sha256
export const connectBrowserHash = sha256

export const signConnectState = (state: Omit<ConnectState, "typ">, keys: ReadonlyArray<string>) =>
	signToken(STATE_PREFIX, JSON.stringify({ typ: "connect_sign_in", ...state }), keys)

export const readConnectState = async (
	state: string,
	keys: ReadonlyArray<string>,
): Promise<ConnectState | null> => {
	const payload = await verifyToken(STATE_PREFIX, state, keys)
	return payload === null ? null : Option.getOrNull(decodeState(payload))
}

export const newConnectSignIn = async () => {
	const verifier = random()
	return {
		attempt: random(),
		nonce: random(),
		browser: random(),
		verifier,
		challenge: await sha256(verifier),
	}
}

export type ConnectClientAuth = "none" | "client_secret_basic" | "client_secret_post"

export const connectClientAuth = (
	signIn: ApiSignIn,
	clientSecret: string | null,
): ConnectClientAuth =>
	signIn.api.client_auth ?? (clientSecret === null ? "none" : "client_secret_basic")

export const connectAuthorizationUrl = (
	signIn: ApiSignIn,
	request: {
		readonly client_id: string
		readonly scopes: ReadonlyArray<string> | null
		readonly redirect_uri: string
		readonly state: string
		readonly challenge: string
	},
) => {
	const url = oauthEndpoint(signIn.api.authorization_endpoint)
	const scopes = request.scopes ?? signIn.scopes
	const params = {
		response_type: "code",
		client_id: request.client_id,
		redirect_uri: request.redirect_uri,
		state: request.state,
		code_challenge: request.challenge,
		code_challenge_method: "S256",
		...(scopes.length === 0 ? {} : { scope: scopes.join(signIn.separator) }),
	}
	for (const [name, value] of Object.entries({ ...signIn.api.params, ...params })) {
		url.searchParams.set(name, value)
	}
	return url
}

export interface ConnectTokens {
	readonly access_token: string
	readonly refresh_token: string | null
	readonly expires_at: number | null
}

/** A code exchange that gave no tokens. The service's own words stay out of it. */
export class ConnectExchangeFailed extends Data.TaggedError("ConnectExchangeFailed")<{
	readonly reason: Exclude<OAuthSignInFailure["reason"], "authorization_refused">
}> {}

export const isExchangeFailed = (error: unknown): error is ConnectExchangeFailed =>
	Predicate.isTagged(error, "ConnectExchangeFailed")

/** Exchanges a connect page authorization code at the service's token endpoint. */
export const exchangeConnectCode = async (
	signIn: ApiSignIn,
	request: {
		readonly client_id: string
		readonly client_secret: string | null
		readonly code: string
		readonly verifier: string
		readonly redirect_uri: string
	},
	options: { readonly fetch: typeof fetch; readonly now: () => number },
): Promise<ConnectTokens> => {
	const auth = connectClientAuth(signIn, request.client_secret)
	const form = new URLSearchParams({
		grant_type: "authorization_code",
		code: request.code,
		redirect_uri: request.redirect_uri,
		code_verifier: request.verifier,
		client_id: request.client_id,
	})
	const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" })
	if (auth === "client_secret_post" && request.client_secret !== null) {
		form.set("client_secret", request.client_secret)
	}
	if (auth === "client_secret_basic" && request.client_secret !== null) {
		headers.set(
			"authorization",
			`Basic ${btoa(`${encodeURIComponent(request.client_id)}:${encodeURIComponent(request.client_secret)}`)}`,
		)
	}
	const sentAt = options.now()
	const response = await oauthFetch(options.fetch)(
		oauthEndpoint(signIn.api.token_endpoint).href,
		acceptJson({ method: "POST", headers, body: form.toString() }),
	).catch(() => {
		throw new ConnectExchangeFailed({ reason: "service_unavailable" })
	})
	const { status } = response
	if (status === 408 || status === 429 || status >= 500) {
		throw new ConnectExchangeFailed({ reason: "service_unavailable" })
	}
	const body: unknown = await response.json().catch(() => null)
	if (!response.ok || (typeof body === "object" && body !== null && "error" in body)) {
		throw new ConnectExchangeFailed({ reason: "token_refused" })
	}
	const tokens = tokenAnswer(body)
	if (tokens === null || tokens.token_type.toLowerCase() !== "bearer") {
		throw new ConnectExchangeFailed({ reason: "unusable_answer" })
	}
	const lifetime = tokens.expires_in ?? signIn.lifetime
	const expires = lifetime === null ? null : Math.floor(sentAt + lifetime * 1000)
	if (expires !== null && (!Number.isSafeInteger(expires) || expires <= sentAt)) {
		throw new ConnectExchangeFailed({ reason: "unusable_answer" })
	}
	return {
		access_token: tokens.access_token,
		refresh_token: tokens.refresh_token ?? null,
		expires_at: expires,
	}
}
