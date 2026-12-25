import { SessionTokenScope as SessionTokenScopeSchema } from "@checkfu/sdk/Api"
import { Actor } from "@checkfu/sdk/SchemaPrimitives"
import * as Schema from "effect/Schema"

/** Prefix prepended to all signed session-scoped bearer tokens. */
export const SESSION_TOKEN_PREFIX = "ses_tok_"

/** Permission scope granted to a session-scoped bearer token. */
export type SessionTokenScope = SessionTokenScopeSchema

const SessionTokenClaims = Schema.Struct({
	tenantId: Schema.String,
	sessionId: Schema.String,
	scopes: Schema.Array(SessionTokenScopeSchema),
	/** The person the token speaks for; left out, it speaks for no one. */
	actor: Schema.optionalKey(Actor),
	iat: Schema.Finite,
	exp: Schema.Finite,
})

const decodeSessionTokenClaims = Schema.decodeUnknownSync(Schema.fromJsonString(SessionTokenClaims))

/** Verified payload claims embedded in a signed session-scoped bearer token. */
export type SessionTokenClaims = typeof SessionTokenClaims.Type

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

/** Signs payload text as `<prefix><payload>.<signature>`, both base64url, with HMAC-SHA256. */
export const signToken = async (
	prefix: string,
	payload: string,
	signingSecret: string,
): Promise<string> => {
	if (signingSecret.length === 0) {
		throw new Error("Token signing secret must not be empty.")
	}
	const encoded = toBase64Url(new TextEncoder().encode(payload))
	const key = await importHmacKey(signingSecret)
	const sigBytes = new Uint8Array(
		await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded)),
	)
	return `${prefix}${encoded}.${toBase64Url(sigBytes)}`
}

/** Returns the payload text of a token with this prefix and a valid HMAC-SHA256 signature, or null. */
export const verifyToken = async (
	prefix: string,
	token: string,
	signingSecret: string,
): Promise<string | null> => {
	if (signingSecret.length === 0 || !token.startsWith(prefix)) {
		return null
	}
	const rest = token.slice(prefix.length)
	const dot = rest.indexOf(".")
	if (dot <= 0 || dot === rest.length - 1) {
		return null
	}
	const payloadB64 = rest.slice(0, dot)
	const sigBytes = fromBase64Url(rest.slice(dot + 1))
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
	const payloadBytes = valid ? fromBase64Url(payloadB64) : null
	return payloadBytes === null ? null : new TextDecoder().decode(payloadBytes)
}

/**
 * Mints a browser-safe session-scoped bearer token (`ses_tok_...`, PR 4.1) restricted strictly to
 * one tenant + session + scope set + expiry window.
 */
export const mintSessionToken = (
	claims: SessionTokenClaims,
	signingSecret: string,
): Promise<string> => signToken(SESSION_TOKEN_PREFIX, JSON.stringify(claims), signingSecret)

/** Verifies a session token's HMAC-SHA256 signature and expiry, returning its claims or null. */
export const verifySessionToken = async (
	token: string,
	signingSecret: string,
	nowSec: number = Math.floor(Date.now() / 1000),
): Promise<SessionTokenClaims | null> => {
	const payload = await verifyToken(SESSION_TOKEN_PREFIX, token, signingSecret)
	if (payload === null) {
		return null
	}
	try {
		const claims = decodeSessionTokenClaims(payload)
		if (claims.exp <= nowSec) {
			return null
		}
		return claims
	} catch {
		return null
	}
}
