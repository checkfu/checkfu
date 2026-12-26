import { clientCredentials } from "@checkfu/sdk/CredentialTarget"
import type { CredentialSend } from "@checkfu/sdk/CredentialTarget"
import { hasPublicHost } from "@checkfu/sdk/WebhookUrl"
import * as Base64Url from "effect/encoding/Base64Url"
import { jwtBearerForm } from "./JwtBearer.ts"
import { readBearer } from "./TokenResponse.ts"
import type { Bearer } from "./TokenResponse.ts"

const MINT_TIMEOUT_MS = 10_000
const MAX_HELD_BEARERS = 256

type JwtBearerRule = Extract<CredentialSend, { readonly type: "jwt_bearer" }>
type MintRule =
	| Extract<CredentialSend, { readonly type: "client_credentials" }>
	| (JwtBearerRule & { readonly token_url: string })

/** The rule when requests carry an access token earned at its token address, else undefined. */
export const mintRule = (send: CredentialSend): MintRule | undefined =>
	send.type === "client_credentials"
		? send
		: send.type === "jwt_bearer" && send.token_url !== undefined
			? { ...send, token_url: send.token_url }
			: undefined

interface TokenRequest {
	readonly authorization?: string
	readonly form: Readonly<Record<string, string>>
}

const tokenRequest = async (
	rule: MintRule,
	token: string,
	nowMs: number,
): Promise<TokenRequest | null> => {
	const scopes = rule.scopes ?? []
	if (rule.type === "jwt_bearer") {
		const form = await jwtBearerForm(rule.token_url, scopes, token, nowMs)
		return form === null ? null : { form }
	}
	const client = clientCredentials(token)
	if (client === null) {
		return null
	}
	const form = {
		grant_type: "client_credentials",
		...(scopes.length === 0 ? {} : { scope: scopes.join(" ") }),
		...(rule.audience === undefined ? {} : { audience: rule.audience }),
	}
	return rule.client_auth === "body"
		? { form: { ...form, client_id: client.clientId, client_secret: client.clientSecret } }
		: { authorization: `Basic ${client.basic}`, form }
}

const held = new Map<string, Bearer>()
const minting = new Map<string, Promise<Bearer | null>>()

const bearerKey = async (rule: MintRule, token: string): Promise<string> =>
	Base64Url.encode(
		new Uint8Array(
			await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(
					JSON.stringify([
						rule.type,
						rule.token_url,
						rule.scopes ?? [],
						...(rule.type === "client_credentials"
							? [rule.audience ?? null, rule.client_auth ?? "basic"]
							: []),
						token,
					]),
				),
			),
		),
	)

const mint = async (
	rule: MintRule,
	token: string,
	fetchFn: typeof fetch,
	nowMs: number,
): Promise<Bearer | null> => {
	if (!hasPublicHost(rule.token_url)) {
		return null
	}
	const request = await tokenRequest(rule, token, nowMs)
	if (request === null) {
		return null
	}
	const response = await fetchFn(
		new Request(rule.token_url, {
			method: "POST",
			headers: {
				accept: "application/json",
				"accept-encoding": "identity",
				"content-type": "application/x-www-form-urlencoded",
				...(request.authorization === undefined ? {} : { authorization: request.authorization }),
			},
			body: new URLSearchParams(request.form).toString(),
			redirect: "manual",
			signal: AbortSignal.timeout(MINT_TIMEOUT_MS),
		}),
	).catch(() => null)
	if (response === null) {
		return null
	}
	if (response.status !== 200) {
		void response.body?.cancel().catch(() => undefined)
		return null
	}
	return readBearer(response, nowMs).catch(() => null)
}

/**
 * The access token a credential earns at its rule's token address, held in memory until shortly
 * before it expires. Concurrent callers share one token request. `held` says the token was earned
 * by an earlier call, and `rejected` forgets it after the API refused it. Null when the secret
 * does not fit the rule or the address gave no token.
 */
export const mintedBearer = async (
	rule: MintRule,
	token: string,
	fetchFn: typeof fetch,
	now: () => number = Date.now,
): Promise<{
	readonly token: string
	readonly held: boolean
	readonly rejected: () => void
} | null> => {
	const key = await bearerKey(rule, token)
	const current = held.get(key)
	let bearer = current !== undefined && current.expiresAt > now() ? current : null
	const wasHeld = bearer !== null
	if (bearer === null) {
		held.delete(key)
		let pending = minting.get(key)
		if (pending === undefined) {
			pending = mint(rule, token, fetchFn, now()).finally(() => minting.delete(key))
			minting.set(key, pending)
		}
		bearer = await pending
		if (bearer === null) {
			return null
		}
		if (!held.has(key)) {
			for (const [other, entry] of held) {
				if (entry.expiresAt <= now() || held.size >= MAX_HELD_BEARERS) {
					held.delete(other)
				}
			}
			held.set(key, bearer)
		}
	}
	const sent = bearer
	return {
		token: sent.token,
		held: wasHeld,
		rejected: () => {
			if (held.get(key) === sent) {
				held.delete(key)
			}
		},
	}
}
