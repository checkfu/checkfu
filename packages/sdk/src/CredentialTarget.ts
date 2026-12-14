import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import {
	HEADER_NAME,
	MAX_CREDENTIAL_TARGET_LENGTH,
	MAX_CREDENTIAL_TARGETS,
	ENCODED_SEPARATOR,
	MAX_SEND_TEMPLATE_LENGTH,
	REFUSED_HEADERS,
	TOKEN_PLACEHOLDER,
	canonicalCredentialTarget,
	credentialHost,
	parsedUrl,
} from "./CredentialTargetUrl.ts"
import type { TargetMatch } from "./CredentialTargetUrl.ts"
import type { CredentialAuth } from "./Schemas.ts"
import { isLocalOrPrivateHost } from "./WebhookUrl.ts"

export {
	BEARER_SEND,
	MAX_CREDENTIAL_TARGET_LENGTH,
	MAX_CREDENTIAL_TARGETS,
	MAX_SEND_TEMPLATE_LENGTH,
	TOKEN_PLACEHOLDER,
	canonicalCredentialTarget,
	credentialHostTarget,
	matchesAnyTarget,
	matchesBinding,
	matchesTarget,
} from "./CredentialTargetUrl.ts"
export type { TargetMatch } from "./CredentialTargetUrl.ts"

const placeholders = (template: string): number => template.split(TOKEN_PLACEHOLDER).length - 1

const SendTemplate = Schema.String.check(
	Schema.isMaxLength(MAX_SEND_TEMPLATE_LENGTH),
	Schema.isPattern(/^[ -~]*$/u, { expected: "printable ASCII on a single line" }),
)

const HeaderName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
	Schema.isPattern(HEADER_NAME, { expected: "a header name" }),
)

const BasicUsername = SendTemplate.check(
	Schema.isPattern(/^[^:]*$/u, { expected: "a username without a colon" }),
)

export const HeaderSend = Schema.Struct({
	type: Schema.Literal("header"),
	name: HeaderName.annotate({ description: "The request header the credential is sent in" }),
	value: SendTemplate.annotate({
		description: `The header's value. ${TOKEN_PLACEHOLDER} is replaced with the credential's token.`,
	}),
})

export const BasicSend = Schema.Struct({
	type: Schema.Literal("basic"),
	username: BasicUsername.annotate({
		description: `The Basic auth username. Either the username or the password holds ${TOKEN_PLACEHOLDER}; the other is not secret: it is stored, returned and recorded as written.`,
	}),
	password: SendTemplate.annotate({
		description: `The Basic auth password. Either the username or the password holds ${TOKEN_PLACEHOLDER}; the other is not secret: it is stored, returned and recorded as written.`,
	}),
})

const PATH_PREFIX = /^\/[A-Za-z0-9_-]{0,64}\{token\}$/u

export const PathPrefixSend = Schema.Struct({
	type: Schema.Literal("path_prefix"),
	prefix: SendTemplate.check(
		Schema.isPattern(PATH_PREFIX, { expected: "one path segment ending in {token}" }),
	).annotate({
		description: "One path segment prepended after the request matches the credential scope.",
	}),
})

const QUERY_NAME = /^[A-Za-z0-9_.~-]{1,64}$/u

export const QuerySend = Schema.Struct({
	type: Schema.Literal("query"),
	name: Schema.String.check(
		Schema.isPattern(QUERY_NAME, { expected: "a query parameter name" }),
	).annotate({
		description:
			"The query parameter that carries the token. It is set after the request matches the credential scope and replaces a value the caller sent under the same name.",
	}),
})

const MAX_TOKEN_SCOPES = 32

const tokenUrlProblem = (input: string): string | undefined => {
	const url = parsedUrl(input, false)
	return url === undefined ||
		url.search !== "" ||
		url.hash !== "" ||
		ENCODED_SEPARATOR.test(input) ||
		isLocalOrPrivateHost(url.hostname)
		? "The token URL must be an https:// URL on a public host with no user name, password, query, fragment or encoded slash."
		: undefined
}

const TokenUrl = Schema.String.check(
	Schema.isMaxLength(MAX_CREDENTIAL_TARGET_LENGTH),
	Schema.makeFilter((input: string) => tokenUrlProblem(input) ?? true),
)

const TokenScopes = Schema.Array(
	Schema.String.check(
		Schema.isPattern(/^[!#-[\]-~]{1,256}$/u, { expected: "an OAuth scope without spaces" }),
	),
).check(Schema.isMaxLength(MAX_TOKEN_SCOPES))

const KEPT_TOKEN =
	"which is kept until shortly before it expires, asked for again once if the API answers 401, and never returned"

export const JwtBearerSend = Schema.Struct({
	type: Schema.Literal("jwt_bearer"),
	token_url: Schema.optionalKey(
		TokenUrl.annotate({
			description: `The public HTTPS token address that exchanges a signed assertion for an access token. When set, the scope names the API addresses instead: each request to the scope is sent with \`Authorization: Bearer\` and an access token earned here, ${KEPT_TOKEN}.`,
		}),
	),
	scopes: Schema.optionalKey(
		TokenScopes.annotate({
			description: `Up to ${MAX_TOKEN_SCOPES} OAuth scopes the access token is requested with. Only with token_url.`,
		}),
	),
}).annotate({
	description:
		"The token is a service account key file, base64 encoded. It is never sent. Without token_url, each request to the scope is a token request (RFC 7523), and the key signs its assertion, whose audience is the request's address. With token_url, each request to the scope carries an access token the key earned at that address.",
})

export const ClientCredentialsSend = Schema.Struct({
	type: Schema.Literal("client_credentials"),
	token_url: TokenUrl.annotate({
		description: `The public HTTPS token address that exchanges the client ID and secret for an access token (RFC 6749 client credentials grant). Each request to the scope is sent with \`Authorization: Bearer\` and an access token earned here, ${KEPT_TOKEN}.`,
	}),
	scopes: Schema.optionalKey(
		TokenScopes.annotate({
			description: `Up to ${MAX_TOKEN_SCOPES} OAuth scopes the access token is requested with.`,
		}),
	),
	audience: Schema.optionalKey(
		Schema.String.check(
			Schema.isPattern(/^[!-~]{1,512}$/u, { expected: "visible ASCII without spaces" }),
		).annotate({
			description:
				"The audience the access token is requested for, for a token address that asks for one.",
		}),
	),
	client_auth: Schema.optionalKey(
		Schema.Literals(["basic", "body"]).annotate({
			description:
				"How the client ID and secret reach the token address: as HTTP Basic auth (basic, the default) or as the client_id and client_secret form fields (body).",
		}),
	),
}).annotate({
	description:
		"The token is the OAuth client ID and client secret joined by a colon (client_id:client_secret); the client ID holds no colon. It is sent only to token_url, and each request to the scope carries the access token it earned there.",
})

const SEND_DESCRIPTION =
	"How the token is attached to each request: a header, HTTP Basic auth, a path prefix, a query parameter, a service account key that signs token requests or earns the access token each request carries (jwt_bearer), or an OAuth client ID and secret that earn the access token each request carries (client_credentials). In a header, Basic auth or path prefix rule {token} appears exactly once. The remaining rule is stored and returned as written."

export const CredentialSend = Schema.Union([
	HeaderSend,
	BasicSend,
	PathPrefixSend,
	QuerySend,
	JwtBearerSend,
	ClientCredentialsSend,
]).annotate({
	description: SEND_DESCRIPTION,
})
export type CredentialSend = typeof CredentialSend.Type

export const sendProblem = (send: CredentialSend): string | undefined => {
	if (send.type === "jwt_bearer") {
		return send.token_url === undefined
			? send.scopes === undefined
				? undefined
				: "A jwt_bearer rule may name scopes only with a token_url."
			: tokenUrlProblem(send.token_url)
	}
	if (send.type === "client_credentials") {
		return tokenUrlProblem(send.token_url)
	}
	if (send.type === "path_prefix") {
		return PATH_PREFIX.test(send.prefix)
			? undefined
			: "The path prefix must be one segment ending in {token}."
	}
	if (send.type === "query") {
		return QUERY_NAME.test(send.name)
			? undefined
			: "The query parameter name may contain letters, digits, dots, underscores, tildes and hyphens."
	}
	if (send.type === "header") {
		const name = send.name.toLowerCase()
		if (REFUSED_HEADERS.has(name) || name.startsWith("mcp-")) {
			return `The ${send.name} header cannot carry a credential.`
		}
	}
	const uses =
		send.type === "header"
			? [placeholders(send.value)]
			: [placeholders(send.username), placeholders(send.password)]
	if (uses.some((count) => count > 1)) {
		return `"${TOKEN_PLACEHOLDER}" may appear at most once in each template.`
	}
	return uses.reduce((total, count) => total + count, 0) === 1
		? undefined
		: `The send rule must use "${TOKEN_PLACEHOLDER}" exactly once.`
}

export const CredentialSendInput = CredentialSend.check(
	Schema.makeFilter((send: CredentialSend) => sendProblem(send) ?? true),
).annotate({ description: SEND_DESCRIPTION })

export const CredentialTarget = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_CREDENTIAL_TARGET_LENGTH),
)

export const CredentialTargets = Schema.Array(CredentialTarget)
	.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_CREDENTIAL_TARGETS))
	.annotate({
		description:
			"The HTTPS URL prefixes the token may be sent to. A request matches when it has the same host and its path is the prefix or continues it after a slash.",
	})

const CredentialTargetInput = Schema.String.check(
	Schema.isMaxLength(MAX_CREDENTIAL_TARGET_LENGTH),
	Schema.makeFilter(
		(input: string) =>
			parsedUrl(input, false) !== undefined || "an https:// URL with no user name or password",
	),
	Schema.makeFilter(
		(input: string) =>
			!ENCODED_SEPARATOR.test(input) || "a URL without an encoded slash or backslash (%2F, %5C)",
	),
).pipe(
	Schema.decodeTo(CredentialTarget, {
		decode: SchemaGetter.transform(canonicalCredentialTarget),
		encode: SchemaGetter.passthrough(),
	}),
)

export const CredentialTargetsInput = Schema.Array(CredentialTargetInput)
	.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_CREDENTIAL_TARGETS),
		Schema.makeFilter(
			(targets: ReadonlyArray<string>) =>
				new Set(targets).size === targets.length || "Each target may appear only once.",
		),
	)
	.annotate({
		description: `Up to ${MAX_CREDENTIAL_TARGETS} HTTPS URL prefixes the token may be sent to. Query and fragment are dropped.`,
	})

const CredentialHostInput = Schema.String.check(
	Schema.isMaxLength(MAX_CREDENTIAL_TARGET_LENGTH),
	Schema.makeFilter(
		(input: string) =>
			credentialHost(input) !== undefined ||
			"a host name, optionally with a port, such as api.github.com",
	),
).pipe(
	Schema.decodeTo(CredentialTarget, {
		decode: SchemaGetter.transform((input) => credentialHost(input) ?? input),
		encode: SchemaGetter.passthrough(),
	}),
)

export const CredentialHostsInput = Schema.Array(CredentialHostInput)
	.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_CREDENTIAL_TARGETS),
		Schema.makeFilter(
			(hosts: ReadonlyArray<string>) =>
				new Set(hosts).size === hosts.length || "Each host may appear only once.",
		),
	)
	.annotate({
		description: `Up to ${MAX_CREDENTIAL_TARGETS} hosts the token is sent to over HTTPS, on any path.`,
	})

export interface CredentialBinding {
	readonly match: TargetMatch
	readonly targets: ReadonlyArray<string>
	readonly send: CredentialSend
}

export const credentialBinding = (auth: CredentialAuth): CredentialBinding => ({
	...auth.scope,
	send: auth.send,
})

const decodeServiceAccountKey = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			client_email: Schema.String.check(Schema.isPattern(/^[^\s@]{1,128}@[A-Za-z0-9.-]{1,253}$/u)),
			private_key: Schema.String.check(
				Schema.isPattern(
					/^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]{1,8192}-----END PRIVATE KEY-----\n?$/u,
				),
			),
			private_key_id: Schema.optionalKey(
				Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u)),
			),
		}),
	),
)

interface ServiceAccountKey {
	readonly text: string
	readonly clientEmail: string
	readonly privateKey: string
	readonly keyId?: string
}

export const serviceAccountKey = (token: string): ServiceAccountKey | null => {
	let text: string
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(
			Uint8Array.from(atob(token), (byte) => byte.charCodeAt(0)),
		)
	} catch {
		return null
	}
	const key = Option.getOrNull(decodeServiceAccountKey(text))
	if (key === null) {
		return null
	}
	const { client_email, private_key, private_key_id } = key
	return {
		text,
		clientEmail: client_email,
		privateKey: private_key,
		...(private_key_id === undefined ? {} : { keyId: private_key_id }),
	}
}

interface ClientCredentials {
	readonly clientId: string
	readonly clientSecret: string
	/** The base64 pair of an HTTP Basic header, each part form-encoded first (RFC 6749 §2.3.1). */
	readonly basic: string
}

export const clientCredentials = (token: string): ClientCredentials | null => {
	const colon = token.indexOf(":")
	if (colon < 1 || colon === token.length - 1) {
		return null
	}
	const clientId = token.slice(0, colon)
	const clientSecret = token.slice(colon + 1)
	return {
		clientId,
		clientSecret,
		basic: btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`),
	}
}

export const tokenProblem = (send: CredentialSend, token: string): string | undefined => {
	if (send.type === "client_credentials") {
		return clientCredentials(token) === null
			? "A client_credentials credential's token is the client ID and client secret joined by a colon: client_id:client_secret."
			: undefined
	}
	if (send.type === "jwt_bearer") {
		return serviceAccountKey(token) === null
			? "A jwt_bearer credential's token is a service account key file, base64 encoded, with client_email and private_key."
			: undefined
	}
	if (send.type === "path_prefix" && !/^[A-Za-z0-9:_-]+$/u.test(token)) {
		return "A path credential token may contain letters, digits, colons, underscores and hyphens."
	}
	if (send.type === "basic" && send.username.includes(TOKEN_PLACEHOLDER) && token.includes(":")) {
		return "This credential sends its token as the Basic auth username, which cannot contain a colon. Use a token without one, or put the token in the password."
	}
	return undefined
}

const filled = (template: string, token: string): string =>
	template.split(TOKEN_PLACEHOLDER).join(token)

const queryPairName = (pair: string): string | undefined =>
	new URLSearchParams(pair).keys().next().value

export const sendAddress = (send: CredentialSend, token: string, url: string): string | null => {
	if (send.type !== "path_prefix" && send.type !== "query") {
		return url
	}
	if (sendProblem(send) !== undefined || tokenProblem(send, token) !== undefined) {
		return null
	}
	const target = new URL(url)
	if (send.type === "path_prefix") {
		target.pathname = filled(send.prefix, token) + target.pathname
		return target.href
	}
	const kept = target.search
		.slice(1)
		.split("&")
		.filter((pair) => pair !== "" && queryPairName(pair) !== send.name)
	target.search = [...kept, `${send.name}=${encodeURIComponent(token)}`].join("&")
	return target.href
}

const decodedBasicSecrets = (header: string): ReadonlyArray<string> => {
	const encoded = /^Basic +([^ ]+)$/iu.exec(header.trim())?.[1]
	if (encoded === undefined) {
		return []
	}
	try {
		const bytes = atob(encoded)
		const utf8 = new TextDecoder().decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0)))
		return [
			...new Set(
				[bytes, utf8].flatMap((pair) => {
					const colon = pair.indexOf(":")
					return colon === -1
						? []
						: [pair, pair.slice(0, colon), pair.slice(colon + 1)].filter((value) => value !== "")
				}),
			),
		]
	} catch {
		return []
	}
}

export const sentSecrets = (send: CredentialSend, token: string): ReadonlyArray<string> => {
	if (send.type === "jwt_bearer") {
		const key = serviceAccountKey(token)
		return key === null
			? [token]
			: [
					token,
					key.text,
					key.privateKey,
					...key.privateKey
						.split("\n")
						.filter((line) => line.length >= 16 && !line.startsWith("-")),
				]
	}
	if (send.type === "client_credentials") {
		const client = clientCredentials(token)
		return client === null
			? [token]
			: [token, client.clientSecret, client.basic, `Basic ${client.basic}`]
	}
	if (send.type === "query") {
		return [token]
	}
	if (send.type === "path_prefix") {
		return [token, filled(send.prefix, token)]
	}
	if (send.type === "header") {
		const value = filled(send.value, token)
		return send.name.toLowerCase() === "authorization"
			? [token, value, ...decodedBasicSecrets(value)]
			: [token, value]
	}
	const pair = `${filled(send.username, token)}:${filled(send.password, token)}`
	return [token, pair, btoa(pair), `Basic ${btoa(pair)}`]
}

export const sendHeaders = (
	send: CredentialSend,
	token: string,
): ReadonlyArray<readonly [string, string]> => {
	if (
		send.type === "path_prefix" ||
		send.type === "query" ||
		send.type === "jwt_bearer" ||
		send.type === "client_credentials"
	) {
		return []
	}
	if (send.type === "header") {
		return [[send.name, filled(send.value, token)]]
	}
	return [
		[
			"Authorization",
			`Basic ${btoa(`${filled(send.username, token)}:${filled(send.password, token)}`)}`,
		],
	]
}
