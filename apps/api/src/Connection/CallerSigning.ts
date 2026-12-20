import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { canSealCustody, rewrapCustodyValue } from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"
import type { CustodySql } from "./SecretCustody.ts"
import type { CallerClaims } from "@checkfu/pi/mcp"

export const CALLER_SIGNING_KEYS = "caller-signing-keys"
export const CALLER_TOKEN_ISSUER = "checkfu"
export const CALLER_TOKEN_LIFETIME_SECONDS = 120
const KEY_SIGNS_FOR_MS = 30 * 24 * 60 * 60 * 1000
const KEY_PUBLISHED_FOR_MS = KEY_SIGNS_FOR_MS + 7 * 24 * 60 * 60 * 1000

export interface CallerPublicKey {
	readonly kty: "OKP"
	readonly crv: "Ed25519"
	readonly x: string
	readonly kid: string
	readonly alg: "EdDSA"
	readonly use: "sig"
}

const KeyRow = Schema.Struct({
	kid: Schema.String,
	private_key: Schema.String,
	x: Schema.String,
	created_at: Schema.Finite,
})
type KeyRow = typeof KeyRow.Type
const decodeKeyRow = Schema.decodeUnknownOption(KeyRow)

const encodeJson = (value: unknown): string => Base64Url.encode(JSON.stringify(value))

const randomId = (): string => Base64Url.encode(crypto.getRandomValues(new Uint8Array(16)))

export const makeCallerSigning = (
	sql: CustodySql,
	now: () => number,
	encryption: CustodyEncryption,
) => {
	sql.exec(
		"CREATE TABLE IF NOT EXISTS caller_signing_keys (kid TEXT PRIMARY KEY, private_key TEXT NOT NULL, x TEXT NOT NULL, created_at INTEGER NOT NULL)",
	)
	const { cipher, scope } = encryption
	const aad = (kid: string) => `caller_signing_key:${scope}:${kid}`
	const rows = (): ReadonlyArray<KeyRow> =>
		[
			...sql.exec(
				"SELECT kid, private_key, x, created_at FROM caller_signing_keys ORDER BY created_at DESC, kid DESC",
			),
		].flatMap((row) => Option.toArray(decodeKeyRow(row)))
	const signers = new Map<string, CryptoKey>()

	const prune = (at: number) => {
		sql.exec("DELETE FROM caller_signing_keys WHERE created_at <= ?", at - KEY_PUBLISHED_FOR_MS)
	}

	const activeKey = async (at: number): Promise<{ kid: string; key: CryptoKey } | null> => {
		prune(at)
		const current = rows().find((row) => row.created_at > at - KEY_SIGNS_FOR_MS)
		if (current !== undefined) {
			const held = signers.get(current.kid)
			if (held !== undefined) {
				return { kid: current.kid, key: held }
			}
			const opened = cipher.open(current.private_key, aad(current.kid))
			const pkcs8 = opened.ok ? Base64Url.decode(opened.value) : undefined
			if (pkcs8 === undefined || Result.isFailure(pkcs8)) {
				return null
			}
			const key = await crypto.subtle.importKey(
				"pkcs8",
				new Uint8Array(pkcs8.success),
				{ name: "Ed25519" },
				false,
				["sign"],
			)
			signers.set(current.kid, key)
			return { kid: current.kid, key }
		}
		if (!canSealCustody(cipher)) {
			return null
		}
		const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
		const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey)
		const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey)
		const kid = randomId()
		if (typeof publicJwk.x !== "string") {
			return null
		}
		sql.exec(
			"INSERT INTO caller_signing_keys (kid, private_key, x, created_at) VALUES (?, ?, ?, ?)",
			kid,
			cipher.seal(Base64Url.encode(new Uint8Array(pkcs8)), aad(kid)),
			publicJwk.x,
			at,
		)
		signers.set(kid, pair.privateKey)
		return { kid, key: pair.privateKey }
	}

	const sign = async (claims: CallerClaims): Promise<string | null> => {
		const at = now()
		const active = await activeKey(at)
		if (active === null) {
			return null
		}
		const issuedAt = Math.floor(at / 1000)
		const input = `${encodeJson({ alg: "EdDSA", typ: "JWT", kid: active.kid })}.${encodeJson({
			iss: CALLER_TOKEN_ISSUER,
			sub: claims.agent_id,
			aud: claims.audience,
			iat: issuedAt,
			exp: issuedAt + CALLER_TOKEN_LIFETIME_SECONDS,
			jti: randomId(),
			workspace_id: claims.workspace_id,
			agent_id: claims.agent_id,
			session_id: claims.session_id,
			tool_use_id: claims.tool_use_id,
			...(claims.call_id === undefined ? {} : { call_id: claims.call_id }),
			...(claims.approval === undefined ? {} : { approval: claims.approval }),
			...(claims.actor === undefined ? {} : { actor: claims.actor }),
		})}`
		const signature = await crypto.subtle.sign(
			"Ed25519",
			active.key,
			new TextEncoder().encode(input),
		)
		return `${input}.${Base64Url.encode(new Uint8Array(signature))}`
	}

	const publicKeys = (): ReadonlyArray<CallerPublicKey> => {
		prune(now())
		return rows().map((row) => ({
			kty: "OKP",
			crv: "Ed25519",
			x: row.x,
			kid: row.kid,
			alg: "EdDSA",
			use: "sig",
		}))
	}

	const rewrap = (direction: CustodyRewrapDirection): CustodyRewrapResult => {
		let updated = 0
		let skipped = 0
		let locked = 0
		for (const row of rows()) {
			const outcome = rewrapCustodyValue(cipher, row.private_key, aad(row.kid), direction)
			if (outcome.status === "updated") {
				sql.exec(
					"UPDATE caller_signing_keys SET private_key = ? WHERE kid = ?",
					outcome.value,
					row.kid,
				)
				updated += 1
			} else if (outcome.status === "locked") {
				locked += 1
			} else {
				skipped += 1
			}
		}
		return { updated, skipped, locked }
	}

	return { sign, publicKeys, rewrap }
}

export const CallerKeys = Context.Reference<{
	readonly publicKeys: () => Effect.Effect<ReadonlyArray<CallerPublicKey>>
}>("@checkfu/api/CallerKeys", { defaultValue: () => ({ publicKeys: () => Effect.succeed([]) }) })
