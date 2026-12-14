import { serviceAccountKey } from "@checkfu/sdk/CredentialTarget"
import * as Base64 from "effect/encoding/Base64"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Result from "effect/Result"

export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer"
const ASSERTION_LIFETIME_SECONDS = 3600
const MAX_REQUEST_BYTES = 4096

const encodeJson = (value: unknown): string => Base64Url.encode(JSON.stringify(value))

type ServiceAccountKey = NonNullable<ReturnType<typeof serviceAccountKey>>

const signedAssertion = async (
	key: ServiceAccountKey,
	audience: string,
	scope: string | null,
	nowMs: number,
): Promise<string | null> => {
	const der = Base64.decode(key.privateKey.replaceAll(/-----[A-Z ]+-----|\n/gu, ""))
	if (Result.isFailure(der)) {
		return null
	}
	let signer: CryptoKey
	try {
		signer = await crypto.subtle.importKey(
			"pkcs8",
			new Uint8Array(der.success),
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["sign"],
		)
	} catch {
		return null
	}
	const issuedAt = Math.floor(nowMs / 1000)
	const signingInput = `${encodeJson({
		alg: "RS256",
		typ: "JWT",
		...(key.keyId === undefined ? {} : { kid: key.keyId }),
	})}.${encodeJson({
		iss: key.clientEmail,
		...(scope === null ? {} : { scope }),
		aud: audience,
		iat: issuedAt,
		exp: issuedAt + ASSERTION_LIFETIME_SECONDS,
	})}`
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		signer,
		new TextEncoder().encode(signingInput),
	)
	return `${signingInput}.${Base64Url.encode(new Uint8Array(signature))}`
}

/**
 * Turn a token request into one carrying an assertion signed with the service account key: the
 * caller's form may name only the jwt-bearer grant and a scope, and the assertion's audience is
 * the request's own address. Null when the request or the key does not fit.
 */
export const signedTokenRequest = async (
	request: Request,
	token: string,
	nowMs: number,
): Promise<{ readonly request: Request; readonly assertion: string } | null> => {
	const key = serviceAccountKey(token)
	const url = URL.parse(request.url)
	if (
		key === null ||
		url === null ||
		url.search !== "" ||
		request.method !== "POST" ||
		request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
			"application/x-www-form-urlencoded"
	) {
		return null
	}
	const body = await request.clone().text()
	if (body.length > MAX_REQUEST_BYTES) {
		return null
	}
	const form = new URLSearchParams(body)
	const names = [...form.keys()]
	if (
		form.get("grant_type") !== JWT_BEARER_GRANT ||
		names.some((name) => name !== "grant_type" && name !== "scope") ||
		new Set(names).size !== names.length
	) {
		return null
	}
	const assertion = await signedAssertion(key, url.href, form.get("scope"), nowMs)
	if (assertion === null) {
		return null
	}
	const headers = new Headers(request.headers)
	headers.delete("content-length")
	return {
		assertion,
		request: new Request(request, {
			method: "POST",
			headers,
			body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion }).toString(),
		}),
	}
}

/** The token request form for a key and scopes: the jwt-bearer grant with a signed assertion. */
export const jwtBearerForm = async (
	tokenUrl: string,
	scopes: ReadonlyArray<string>,
	token: string,
	nowMs: number,
): Promise<Record<string, string> | null> => {
	const key = serviceAccountKey(token)
	const assertion =
		key === null
			? null
			: await signedAssertion(key, tokenUrl, scopes.length === 0 ? null : scopes.join(" "), nowMs)
	return assertion === null ? null : { grant_type: JWT_BEARER_GRANT, assertion }
}
