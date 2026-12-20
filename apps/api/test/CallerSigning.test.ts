import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "@effect/vitest"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { makeCallerSigning } from "../src/Connection/CallerSigning.ts"
import {
	makeAesGcmCustodyCipher,
	unconfiguredCustodyCipher,
} from "../src/Connection/CustodyCipher.ts"
import type { CustodyCipherService } from "../src/Connection/CustodyCipher.ts"

const DAY = 24 * 60 * 60 * 1000
const CLAIMS = {
	audience: "https://tools.example.com/mcp",
	workspace_id: "wksp_1",
	agent_id: "agent_1",
	session_id: "sesn_1",
	tool_use_id: "tu_1_7",
	call_id: "call_1",
	approval: "approved",
	actor: "alice",
} as const

const sqlOf = (db: DatabaseSync) => ({
	exec: (query: string, ...bindings: ReadonlyArray<string | number | null>) => {
		const statement = db.prepare(query)
		if (statement.columns().length > 0) {
			return statement.all(...bindings) as ReadonlyArray<object>
		}
		statement.run(...bindings)
		return []
	},
	transaction: <A>(run: () => A) => run(),
})

const store = (cipher: CustodyCipherService) => {
	const db = new DatabaseSync(":memory:")
	let now = 1_800_000_000_000
	const signing = makeCallerSigning(sqlOf(db), () => now, { cipher, scope: "caller-signing-keys" })
	return {
		db,
		signing,
		advance: (ms: number) => {
			now += ms
		},
		now: () => now,
	}
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

const decodePart = (part: string | undefined): Schema.JsonObject => {
	const bytes = Base64Url.decode(part ?? "")
	return Result.isSuccess(bytes)
		? Option.getOrElse(decodeJson(new TextDecoder().decode(bytes.success)), () => ({}))
		: {}
}

const verify = async (
	token: string,
	keys: ReadonlyArray<{ readonly kid: string; readonly x: string }>,
): Promise<boolean> => {
	const [header, payload, signature] = token.split(".")
	const key = keys.find(({ kid }) => kid === decodePart(header)["kid"])
	const bytes = Base64Url.decode(signature ?? "")
	if (key === undefined || Result.isFailure(bytes)) {
		return false
	}
	const publicKey = await crypto.subtle.importKey(
		"jwk",
		{ kty: "OKP", crv: "Ed25519", x: key.x },
		{ name: "Ed25519" },
		false,
		["verify"],
	)
	return crypto.subtle.verify(
		"Ed25519",
		publicKey,
		new Uint8Array(bytes.success),
		new TextEncoder().encode(`${header}.${payload}`),
	)
}

describe("caller tokens", () => {
	it("signs a two-minute token naming the call that verifies with the published keys", async () => {
		const { signing, now } = store(makeAesGcmCustodyCipher({ keys: ["first"] }))
		const token = await signing.sign(CLAIMS)
		expect(token).not.toBeNull()
		const keys = signing.publicKeys()
		expect(keys).toHaveLength(1)
		expect(keys[0]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig" })
		expect(await verify(token ?? "", keys)).toBe(true)
		const [header, payload] = (token ?? "").split(".")
		expect(decodePart(header)).toEqual({ alg: "EdDSA", typ: "JWT", kid: keys[0]?.kid })
		const iat = Math.floor(now() / 1000)
		expect(decodePart(payload)).toEqual({
			iss: "checkfu",
			sub: "agent_1",
			aud: CLAIMS.audience,
			iat,
			exp: iat + 120,
			jti: expect.any(String),
			workspace_id: "wksp_1",
			agent_id: "agent_1",
			session_id: "sesn_1",
			tool_use_id: "tu_1_7",
			call_id: "call_1",
			approval: "approved",
			actor: "alice",
		})
		const forged = Base64Url.encode(
			JSON.stringify(Object.assign({}, decodePart(payload), { agent_id: "other" })),
		)
		const tampered = `${header}.${forged}.${(token ?? "").split(".")[2]}`
		expect(await verify(tampered, keys)).toBe(false)
	})

	it("keeps the private key sealed and signs nothing when no encryption key is configured", async () => {
		const sealed = store(makeAesGcmCustodyCipher({ keys: ["first"] }))
		await sealed.signing.sign(CLAIMS)
		const rows = sealed.db.prepare("SELECT private_key FROM caller_signing_keys").all()
		expect(rows.map((row) => String(row["private_key"]).startsWith("enc:v1:"))).toEqual([true])

		const unsealed = store(unconfiguredCustodyCipher)
		expect(await unsealed.signing.sign(CLAIMS)).toBeNull()
		expect(unsealed.signing.publicKeys()).toEqual([])
	})

	it("starts a new key after 30 days and publishes the old one for 7 more", async () => {
		const { signing, advance } = store(makeAesGcmCustodyCipher({ keys: ["first"] }))
		await signing.sign(CLAIMS)
		const [first] = signing.publicKeys()
		advance(30 * DAY + 1)
		const token = await signing.sign(CLAIMS)
		const keys = signing.publicKeys()
		expect(keys.map(({ kid }) => kid)).toContain(first?.kid)
		expect(keys).toHaveLength(2)
		expect(await verify(token ?? "", keys)).toBe(true)
		expect(await verify(token ?? "", first === undefined ? [] : [first])).toBe(false)
		advance(7 * DAY)
		expect(signing.publicKeys().map(({ kid }) => kid)).not.toContain(first?.kid)
		expect(signing.publicKeys()).toHaveLength(1)
	})

	it("reseals its keys under a new encryption key and still signs with them", async () => {
		const before = store(makeAesGcmCustodyCipher({ keys: ["first"] }))
		await before.signing.sign(CLAIMS)
		const [kept] = before.signing.publicKeys()
		const rotated = makeCallerSigning(sqlOf(before.db), before.now, {
			cipher: makeAesGcmCustodyCipher({ keys: ["second", "first"] }),
			scope: "caller-signing-keys",
		})
		expect(rotated.rewrap("rotate")).toEqual({ updated: 1, skipped: 0, locked: 0 })
		const afterOnly = makeCallerSigning(sqlOf(before.db), before.now, {
			cipher: makeAesGcmCustodyCipher({ keys: ["second"] }),
			scope: "caller-signing-keys",
		})
		const token = await afterOnly.sign(CLAIMS)
		expect(await verify(token ?? "", kept === undefined ? [] : [kept])).toBe(true)
	})
})
