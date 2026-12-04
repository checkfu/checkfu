import { describe, expect, it } from "@effect/vitest"
import { BEARER_SEND, credentialBinding } from "@checkfu/sdk/CredentialTarget"
import * as Schema from "effect/Schema"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import {
	SessionHostCalls,
	putSecretArguments,
	scopedSecretCall,
} from "../src/Harness/SessionHostCalls.ts"
import { exactToken, makeCustodyDatabase } from "./helpers/CustodyDatabase.ts"

const TARGET = "https://docs.mcp.example/mcp"
const secret = (token: string) => exactToken(token, TARGET)

const vault = () => {
	const database = makeCustodyDatabase()
	return { ...database, custody: makeSecretCustody(database.sql) }
}

describe("Sealing a vault's secrets", () => {
	it("removes every secret and keeps the seal, however many credentials the vault ever held", async () => {
		const { custody, rows } = vault()
		for (let index = 0; index < 500; index += 1) {
			custody.put(`vcrd_${index}`, secret(`token-number-${index}`), "create")
			if (index % 2 === 0) {
				custody.erase(`vcrd_${index}`)
			}
		}
		custody.seal()
		expect(rows()).toEqual({ secrets: [], tombstones: [], sealed: true })
		expect(custody.read("vcrd_1")).toBeNull()
		expect(custody.put("vcrd_1", secret("token-again"), "replace")).toEqual({
			refused: "erased",
		})
	})

	it("stopped partway, changes nothing; sealing again finishes", async () => {
		const { custody, rows, failAt } = vault()
		custody.put("vcrd_a", secret("token-a-secret"), "create")
		failAt("INSERT INTO vault")
		expect(() => custody.seal()).toThrow("stopped at")
		expect(rows()).toEqual({ secrets: ["vcrd_a"], tombstones: [], sealed: false })
		custody.seal()
		expect(rows()).toEqual({ secrets: [], tombstones: [], sealed: true })
		expect(custody.read("vcrd_a")).toBeNull()
	})

	it("refuses a create that arrives after the seal", async () => {
		const { custody, rows } = vault()
		custody.seal()
		expect(custody.put("vcrd_late", secret("token-late"), "create")).toEqual({
			refused: "erased",
		})
		expect(rows()).toEqual({ secrets: [], tombstones: [], sealed: true })
	})
})

describe("Erasing one credential's secret", () => {
	it("removes the secret and records the erasure together, even in a sealed vault", async () => {
		const { custody, rows } = vault()
		custody.put("vcrd_a", secret("token-a-secret"), "create")
		custody.put("vcrd_b", secret("token-b-secret"), "create")
		custody.erase("vcrd_a")
		expect(rows()).toEqual({ secrets: ["vcrd_b"], tombstones: ["vcrd_a"], sealed: false })
		custody.seal()
		custody.erase("vcrd_b")
		expect(rows()).toEqual({ secrets: [], tombstones: ["vcrd_b"], sealed: true })
	})

	it("stopped partway, changes nothing; erasing again finishes", async () => {
		const { custody, rows, failAt } = vault()
		custody.put("vcrd_a", secret("token-a-secret"), "create")
		failAt("INSERT OR IGNORE INTO tombstones")
		expect(() => custody.erase("vcrd_a")).toThrow("stopped at")
		expect(rows()).toEqual({ secrets: ["vcrd_a"], tombstones: [], sealed: false })
		custody.erase("vcrd_a")
		expect(rows()).toEqual({ secrets: [], tombstones: ["vcrd_a"], sealed: false })
	})

	it("refuses a create or a replace that arrives after the erasure", async () => {
		const { custody, rows } = vault()
		custody.erase("vcrd_a")
		expect(custody.put("vcrd_a", secret("token-a-secret"), "create")).toEqual({
			refused: "erased",
		})
		expect(custody.put("vcrd_a", secret("token-a-secret"), "replace")).toEqual({
			refused: "erased",
		})
		expect(rows()).toEqual({ secrets: [], tombstones: ["vcrd_a"], sealed: false })
	})
})

describe("Creating a credential's secret", () => {
	it("keeps the secret it holds, so a repeated create never overwrites a rotation", () => {
		const { custody, stored } = vault()
		expect(custody.put("vcrd_a", secret("token-a-secret"), "create")).toEqual({
			refused: null,
		})
		expect(custody.put("vcrd_a", secret("token-rotated"), "replace")).toEqual({
			refused: null,
		})
		expect(custody.put("vcrd_a", secret("token-a-secret"), "create")).toEqual({
			refused: null,
		})
		expect(custody.read("vcrd_a")?.token).toBe("token-rotated")
		expect(stored()).not.toContain("token-a-secret")
	})
})

describe("What a held secret is sent to", () => {
	it("restores the exact scope and send rule of a held credential", () => {
		const { custody, sql } = vault()
		sql.exec(
			"INSERT INTO secrets (credential_id, secret) VALUES (?, ?)",
			"vcrd_exact",
			JSON.stringify(secret("token-for-mcp")),
		)
		const held = custody.read("vcrd_exact")
		expect(held?.token).toBe("token-for-mcp")
		expect(held === null ? null : credentialBinding(held.auth)).toEqual({
			match: "exact",
			targets: [TARGET],
			send: BEARER_SEND,
		})
	})

	it("reports an unreadable create collision and repairs the row on rotation", () => {
		const { custody, sql } = vault()
		sql.exec(
			"INSERT INTO secrets (credential_id, secret) VALUES (?, ?)",
			"vcrd_damaged",
			"unreadable",
		)
		expect(custody.read("vcrd_damaged")).toBeNull()
		expect(() => custody.put("vcrd_damaged", secret("old-token"), "create")).toThrow(
			"The stored credential could not be read.",
		)
		const replacement = secret("rotated-token")
		expect(custody.put("vcrd_damaged", replacement, "replace")).toEqual({ refused: null })
		expect(custody.read("vcrd_damaged")).toEqual(replacement)
	})

	it("keeps an API token's targets and send rule on a replacement, which changes only the token", () => {
		const { custody } = vault()
		const send = { type: "basic" as const, username: "{token}", password: "X" }
		const targets = ["https://api.example.com/v1", "https://files.example.com/"]
		const auth = { type: "static_secret", scope: { match: "prefix", targets }, send } as const
		custody.put("vcrd_api", { auth, token: "token-api-one" }, "create")
		custody.put(
			"vcrd_api",
			{
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: ["https://elsewhere.example/"] },
					send: { type: "header", name: "X-Key", value: "{token}" },
				},
				token: "token-api-two",
			},
			"replace",
		)
		expect(custody.read("vcrd_api")).toEqual({ auth, token: "token-api-two" })
	})
})

describe("Opening a vault with the retained secrets table", () => {
	it("reads and rotates a retained bearer credential at its recorded exact URL", () => {
		const { sql, close } = makeCustodyDatabase()
		const target = TARGET + "?account=reports"
		try {
			sql.exec(
				"CREATE TABLE secrets (credential_id TEXT PRIMARY KEY, secret TEXT NOT NULL, target TEXT NOT NULL)",
			)
			sql.exec(
				"INSERT INTO secrets (credential_id, secret, target) VALUES (?, ?, ?)",
				"vcrd_old",
				JSON.stringify({ type: "static_bearer", token: "original-token" }),
				target,
			)
			const custody = makeSecretCustody(sql)
			expect(custody.read("vcrd_old")).toEqual(exactToken("original-token", target))
			expect(custody.put("vcrd_old", secret("rotated-token"), "replace")).toEqual({
				refused: null,
			})
			expect(custody.read("vcrd_old")).toEqual(exactToken("rotated-token", target))
			expect([...sql.exec("SELECT secret, target FROM secrets")]).toEqual([
				{ secret: JSON.stringify({ type: "static_bearer", token: "rotated-token" }), target },
			])
			custody.erase("vcrd_old")
			expect(custody.read("vcrd_old")).toBeNull()
		} finally {
			close()
		}
	})

	it("writes new exact bearer credentials in the earlier format when the target column exists", () => {
		const { sql, close } = makeCustodyDatabase()
		const target = TARGET + "?account=retained"
		try {
			sql.exec(
				"CREATE TABLE secrets (credential_id TEXT PRIMARY KEY, secret TEXT NOT NULL, target TEXT NOT NULL)",
			)
			const custody = makeSecretCustody(sql)
			const held = exactToken("new-bearer-token", target)
			expect(custody.put("vcrd_exact", held, "create")).toEqual({ refused: null })
			expect([...sql.exec("SELECT secret, target FROM secrets")]).toEqual([
				{ secret: JSON.stringify({ type: "static_bearer", token: held.token }), target },
			])
			expect(makeSecretCustody(sql).read("vcrd_exact")).toEqual(held)
		} finally {
			close()
		}
	})

	it("stores a scoped token in the retained table and reads it after reopening", () => {
		const { sql, close } = makeCustodyDatabase()
		try {
			sql.exec(
				"CREATE TABLE secrets (credential_id TEXT PRIMARY KEY, secret TEXT NOT NULL, target TEXT NOT NULL)",
			)
			const scoped = {
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: ["https://api.example.com/reports"] },
					send: { type: "header", name: "X-Key", value: "{token}" },
				},
				token: "scoped-token",
			} as const
			const custody = makeSecretCustody(sql)
			expect(custody.put("vcrd_scoped", scoped, "create")).toEqual({ refused: null })
			expect(makeSecretCustody(sql).read("vcrd_scoped")).toEqual(scoped)
			custody.seal()
			expect(makeSecretCustody(sql).read("vcrd_scoped")).toBeNull()
		} finally {
			close()
		}
	})
})

describe("Vault custody calls between Worker versions", () => {
	const decode = Schema.decodeUnknownSync(SessionHostCalls.putSecret.args)

	it("adapts the previous put call and keeps the exact target and custody mode", () => {
		const target = TARGET + "?account=reports"
		expect(
			scopedSecretCall(
				decode([
					"vault_test",
					"vcrd_old",
					{ type: "static_bearer", token: "retained-token" },
					target,
					"replace",
				]),
			),
		).toEqual(["vault_test", "vcrd_old", exactToken("retained-token", target), "replace"])
	})

	it("sends established bearer credentials in the previous harness format", () => {
		const readPrevious = Schema.decodeUnknownSync(
			Schema.Tuple([
				Schema.String,
				Schema.String,
				Schema.Struct({ type: Schema.Literal("static_bearer"), token: Schema.String }),
				Schema.String,
				Schema.Literals(["create", "replace"]),
			]),
		)
		const target = TARGET + "?account=retained"
		const held = exactToken("new-api-token", target)
		const args = putSecretArguments("vault_test", "vcrd_exact", held, "replace")
		expect(readPrevious(args)).toEqual([
			"vault_test",
			"vcrd_exact",
			{ type: "static_bearer", token: held.token },
			target,
			"replace",
		])
		expect(scopedSecretCall(decode(args))).toEqual(["vault_test", "vcrd_exact", held, "replace"])
	})

	it("keeps the scoped format for a prefix or a custom send rule", () => {
		const held = secret("scoped-token")
		for (const auth of [
			{ ...held.auth, scope: { match: "prefix", targets: [TARGET] } },
			{ ...held.auth, send: { type: "header", name: "X-Key", value: "{token}" } },
		] as const) {
			const scoped = { ...held, auth }
			expect(putSecretArguments("vault_test", "vcrd_scoped", scoped, "create")).toEqual([
				"vault_test",
				"vcrd_scoped",
				scoped,
				"create",
			])
		}
	})

	it("passes through scoped calls and rejects an invalid retained target", () => {
		const current = ["vault_test", "vcrd_scoped", secret("scoped-token"), "create"]
		expect(scopedSecretCall(decode(current))).toEqual(current)
		expect(() =>
			scopedSecretCall(
				decode([
					"vault_test",
					"vcrd_old",
					{ type: "static_bearer", token: "retained-token" },
					"invalid",
					"create",
				]),
			),
		).toThrow()
	})
})
