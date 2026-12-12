import * as Schema from "effect/Schema"

/** Prefix prepended to all signed session-scoped bearer tokens. */
export const SESSION_TOKEN_PREFIX = "ses_tok_"

/** Permission scope granted to a session-scoped bearer token. */
export type SessionTokenScope = "events:read" | "events:write" | "actions:respond"

const SessionTokenClaimsSchema = Schema.Struct({
	tenantId: Schema.String,
	sessionId: Schema.String,
	scopes: Schema.Array(Schema.Literals(["events:read", "events:write", "actions:respond"])),
	iat: Schema.Finite,
	exp: Schema.Finite,
})

const decodeSessionTokenClaims = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionTokenClaimsSchema),
)

/** Verified payload claims embedded in a signed session-scoped bearer token. */
export interface SessionTokenClaims {
	readonly tenantId: string
	readonly sessionId: string
	readonly scopes: ReadonlyArray<SessionTokenScope>
	readonly iat: number
	readonly exp: number
}

const toBase64Url = (bytes: Uint8Array): string => {
	let binary = ""
	for (const b of bytes) {
		binary += String.fromCharCode(b)
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

const fromBase64Url = (text: string): Uint8Array | null => {
	try {
		const padded =
			text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (text.length % 4)) % 4)
		const binary = atob(padded)
		const out = new Uint8Array(binary.length)
		for (let i = 0; i < binary.length; i += 1) {
			out[i] = binary.charCodeAt(i)
		}
		return out
	} catch {
		return null
	}
}

const importHmacKey = (secret: string) =>
	crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	)

/**
 * Mints a browser-safe session-scoped bearer token (`ses_tok_...`, PR 4.1) restricted strictly to
 * one tenant + session + scope set + expiry window.
 */
export const mintSessionToken = async (
	claims: SessionTokenClaims,
	signingSecret: string,
): Promise<string> => {
	const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)))
	const key = await importHmacKey(signingSecret)
	const sigBytes = new Uint8Array(
		await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)),
	)
	return `${SESSION_TOKEN_PREFIX}${payload}.${toBase64Url(sigBytes)}`
}

/** Verifies a session token's HMAC-SHA256 signature and expiry, returning its claims or null. */
export const verifySessionToken = async (
	token: string,
	signingSecret: string,
	nowSec: number = Math.floor(Date.now() / 1000),
): Promise<SessionTokenClaims | null> => {
	if (!token.startsWith(SESSION_TOKEN_PREFIX)) {
		return null
	}
	const rest = token.slice(SESSION_TOKEN_PREFIX.length)
	const dot = rest.indexOf(".")
	if (dot <= 0 || dot === rest.length - 1) {
		return null
	}
	const payloadB64 = rest.slice(0, dot)
	const sigB64 = rest.slice(dot + 1)
	const sigBytes = fromBase64Url(sigB64)
	if (sigBytes === null) {
		return null
	}
	const sigCopy = new Uint8Array(sigBytes.byteLength)
	sigCopy.set(sigBytes)
	const key = await importHmacKey(signingSecret)
	const valid = await crypto.subtle.verify(
		"HMAC",
		key,
		sigCopy,
		new TextEncoder().encode(payloadB64),
	)
	if (!valid) {
		return null
	}
	const payloadBytes = fromBase64Url(payloadB64)
	if (payloadBytes === null) {
		return null
	}
	try {
		const claims = decodeSessionTokenClaims(new TextDecoder().decode(payloadBytes))
		if (claims.exp <= nowSec) {
			return null
		}
		return claims
	} catch {
		return null
	}
}
