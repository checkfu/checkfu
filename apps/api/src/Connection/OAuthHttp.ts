import * as Data from "effect/Data"
import * as Predicate from "effect/Predicate"
import { sha256Hex } from "../Sha256Hex.ts"
import type { OAuthProfile, OAuthTokenPair, StoredOAuthGrant } from "./OAuthGrantStore.ts"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import { tokenAnswer } from "./TokenResponse.ts"

const MAX_RESPONSE_BYTES = 128 * 1024
export const REFRESH_MARGIN_MS = 60_000

// Refresh a minute early, or halfway through a token that lives less than two minutes.
export const refreshAt = (issuedAt: number, expiresAt: number | null): number | null =>
	expiresAt === null
		? null
		: expiresAt - Math.min(REFRESH_MARGIN_MS, Math.max(0, Math.floor((expiresAt - issuedAt) / 2)))
const HTTP_TIMEOUT_MS = 10_000
export const oauthEndpoint = (value: string): URL => {
	const url = new URL(value)
	const hostname = url.hostname.replace(/\.+$/u, "")
	if (
		url.protocol !== "https:" ||
		url.username !== "" ||
		url.password !== "" ||
		value.includes("#") ||
		isLocalOrPrivateHost(hostname) ||
		hostname.startsWith("[") ||
		/^\d+(?:\.\d+){3}$/u.test(hostname)
	) {
		throw new Error("OAuth requires an HTTPS server hostname.")
	}
	return url
}

export const oauthScopes = (value: string): ReadonlyArray<string> => {
	if (value.length > 8192 || /[^\u0020\u0021\u0023-\u005B\u005D-\u007E]/u.test(value)) {
		throw new Error("The authorization server returned invalid permissions.")
	}
	return [...new Set(value.split(" ").filter(Boolean))]
}

/** Reads the scopes a token answer names, which some services separate with commas. */
export const grantedScopes = (
	value: string,
	profile: Pick<OAuthProfile, "scope_separator">,
): ReadonlyArray<string> =>
	oauthScopes(
		profile.scope_separator === undefined ? value : value.replaceAll(profile.scope_separator, " "),
	)

const refreshForm = async (
	endpoint: URL,
	init: RequestInit | undefined,
	profile: OAuthProfile,
): Promise<RequestInit> => {
	if (profile.refresh_redirect_uri === undefined && profile.scope_separator === undefined) {
		return init ?? {}
	}
	const form = new URLSearchParams(await new Request(endpoint, init).text())
	const scope = form.get("scope")
	if (scope !== null && profile.scope_separator !== undefined) {
		form.set("scope", oauthScopes(scope).join(profile.scope_separator))
	}
	if (profile.refresh_redirect_uri !== undefined) {
		form.set("redirect_uri", profile.refresh_redirect_uri)
	}
	return { ...init, body: form }
}

/** The callback path segment that names one authorization server, so a response cannot be replayed from another. */
export const issuerKey = (issuer: string): Promise<string> => sha256Hex(issuer)

/** Asks a token endpoint for JSON, which some answer with a form-encoded body otherwise. */
export const acceptJson = (init: RequestInit | undefined): RequestInit => {
	const headers = new Headers(init?.headers)
	headers.set("accept", "application/json")
	return { ...init, headers }
}

const bounded = async (response: Response): Promise<Response> => {
	if (response.redirected || (response.status >= 300 && response.status < 400)) {
		void response.body?.cancel().catch(() => undefined)
		throw new Error("The authorization server redirected its token request.")
	}
	if (response.body === null) {
		return response
	}
	const reader = response.body.getReader()
	const chunks: Array<Uint8Array> = []
	let length = 0
	try {
		for (;;) {
			const part = await reader.read()
			if (part.done) {
				break
			}
			length += part.value.byteLength
			if (length > MAX_RESPONSE_BYTES) {
				void reader.cancel().catch(() => undefined)
				throw new Error("The authorization server response was too large.")
			}
			chunks.push(part.value)
		}
	} finally {
		reader.releaseLock()
	}
	const bytes = new Uint8Array(length)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return new Response(bytes, { status: response.status, headers: response.headers })
}

/**
 * Hands the client library a token answer as `tokenAnswer` reads it, so a null field or a missing type does
 * not fail its parse. A body `tokenAnswer` reads no token from becomes an empty answer, which the library refuses.
 */
export const readableTokens = async (response: Response): Promise<Response> => {
	const answer = tokenAnswer(
		await response
			.clone()
			.json()
			.catch(() => null),
	)
	return new Response(JSON.stringify(answer ?? {}), {
		headers: { "content-type": "application/json" },
	})
}

export const oauthFetch =
	(fetchFn: typeof fetch, signal?: AbortSignal): typeof fetch =>
	async (input, init) => {
		oauthEndpoint(
			typeof input === "object" && "url" in input && typeof input.url === "string"
				? input.url
				: String(input),
		)
		const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS)
		const deadline = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
		deadline.throwIfAborted()
		return bounded(await fetchFn(input, { ...init, redirect: "manual", signal: deadline }))
	}

export class OAuthRefreshRefused extends Data.TaggedError("OAuthRefreshRefused")<{
	readonly status: number
	readonly error: string | null
	readonly retryAfter: string | null
}> {}

export const isRefreshRefused = (error: unknown): error is OAuthRefreshRefused =>
	Predicate.isTagged(error, "OAuthRefreshRefused")

const refusal = async (response: Response): Promise<OAuthRefreshRefused | null> => {
	const body: unknown = await response
		.clone()
		.json()
		.catch(() => null)
	const error =
		typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
			? body.error
			: null
	return response.ok && error === null
		? null
		: new OAuthRefreshRefused({
				status: response.status,
				error,
				retryAfter: response.headers.get("retry-after"),
			})
}

export const refreshOAuthTokens = async (
	grant: StoredOAuthGrant,
	options: {
		readonly fetch: typeof fetch
		readonly now: () => number
		readonly signal: AbortSignal
		readonly mayDispatch: () => Promise<boolean>
	},
): Promise<OAuthTokenPair> => {
	const { profile } = grant
	if (profile === null || grant.refresh_token === null) {
		throw new Error("The connection needs authorization.")
	}
	const endpoint = oauthEndpoint(profile.token_endpoint)
	oauthEndpoint(profile.issuer)
	if (profile.resource !== null) {
		oauthEndpoint(profile.resource)
	}
	oauthEndpoint(profile.authorization_endpoint)
	const approved = new Set(oauthScopes(grant.scope))
	const scopeBound = profile.supplied !== true || approved.size > 0
	const { refreshAuthorization } = await import("@modelcontextprotocol/client")
	let sentAt = options.now()
	let dispatched = false
	const tokens = await refreshAuthorization(profile.issuer, {
		metadata: {
			issuer: profile.issuer,
			authorization_endpoint: profile.authorization_endpoint,
			token_endpoint: profile.token_endpoint,
			response_types_supported: ["code"],
			token_endpoint_auth_methods_supported: [profile.client_auth],
		},
		clientInformation: {
			client_id: profile.client_id,
			token_endpoint_auth_method: profile.client_auth,
			...(profile.client_secret === null ? {} : { client_secret: profile.client_secret }),
		},
		refreshToken: grant.refresh_token,
		...(profile.resource === null ? {} : { resource: profile.resource }),
		scope: grant.scope,
		fetchFn: async (input, init) => {
			const url = oauthEndpoint(
				typeof input === "object" && "url" in input && typeof input.url === "string"
					? input.url
					: String(input),
			)
			if (url.href !== endpoint.href || dispatched || !(await options.mayDispatch())) {
				throw new Error("The connection changed before its token request.")
			}
			options.signal.throwIfAborted()
			dispatched = true
			sentAt = options.now()
			const response = await bounded(
				await options.fetch(input, {
					...acceptJson(await refreshForm(endpoint, init, profile)),
					redirect: "manual",
					signal: AbortSignal.any([options.signal, AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
				}),
			)
			const refused = await refusal(response)
			if (refused !== null) {
				throw refused
			}
			return readableTokens(response)
		},
	})
	const granted = grantedScopes(tokens.scope ?? grant.scope, profile)
	if (
		tokens.token_type.toLowerCase() !== "bearer" ||
		(scopeBound && granted.some((scope) => !approved.has(scope)))
	) {
		throw new OAuthRefreshRefused({ status: 200, error: "grant_changed", retryAfter: null })
	}
	const expiresAt =
		tokens.expires_in === undefined ? null : Math.floor(sentAt + tokens.expires_in * 1000)
	if (
		expiresAt !== null &&
		(!Number.isSafeInteger(expiresAt) || expiresAt < sentAt || tokens.expires_in === 0)
	) {
		throw new OAuthRefreshRefused({ status: 200, error: "grant_changed", retryAfter: null })
	}
	return {
		access_token: tokens.access_token,
		refresh_token: tokens.refresh_token ?? grant.refresh_token,
		expires_at: expiresAt,
		refresh_at: refreshAt(sentAt, expiresAt),
		scope: granted.join(" "),
	}
}
