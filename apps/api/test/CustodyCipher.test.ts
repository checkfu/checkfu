import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { ProviderCredentialId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "vitest"
import { runAttemptExpiryAlarm } from "../src/Connection/Connection.do.ts"
import {
	CREDENTIAL_LOCKED_MESSAGE,
	rewrapCustodyValue,
	sumRewrapResults,
} from "../src/Connection/CustodyCipher.ts"
import type { CustodyCipherService } from "../src/Connection/CustodyCipher.ts"
import { makeMachineFetch } from "../src/Connection/MachineFetch.ts"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeProviderCredentials } from "../src/Connection/ProviderCredentials.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"
import { withRepositoryCredentials } from "../src/Workspace/Repositories.ts"
import { exactToken, makeCustodyDatabase } from "./helpers/CustodyDatabase.ts"

const ENVELOPE_PREFIX = "enc:test:"

const deriveKey = (secret: string): Buffer =>
	createHash("sha256").update(`test-custody-cipher:${secret}`).digest()

const makeAesGcmCipher = (options: {
	readonly keys: ReadonlyArray<string>
	readonly mode?: "encrypt" | "decrypt_only"
}): CustodyCipherService => {
	const mode = options.mode ?? "encrypt"
	const keyBuffers = options.keys.map(deriveKey)
	const seal = (plaintext: string, aad: string): string => {
		if (mode === "decrypt_only") {
			return plaintext
		}
		const active = keyBuffers[0]
		if (active === undefined) {
			throw new Error("No active encryption key configured.")
		}
		const iv = randomBytes(12)
		const cipher = createCipheriv("aes-256-gcm", active, iv)
		cipher.setAAD(Buffer.from(aad, "utf8"))
		const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
		const tag = cipher.getAuthTag()
		return `${ENVELOPE_PREFIX}${iv.toString("base64")}:${Buffer.concat([encrypted, tag]).toString("base64")}`
	}
	const isSealed = (stored: string): boolean => stored.startsWith(ENVELOPE_PREFIX)
	const open = (stored: string, aad: string) => {
		if (!isSealed(stored)) {
			return { ok: true as const, value: stored }
		}
		const rest = stored.slice(ENVELOPE_PREFIX.length)
		const colon = rest.indexOf(":")
		if (colon <= 0) {
			return { ok: false as const, reason: "locked" as const }
		}
		const iv = Buffer.from(rest.slice(0, colon), "base64")
		const combined = Buffer.from(rest.slice(colon + 1), "base64")
		if (iv.length !== 12 || combined.length < 16) {
			return { ok: false as const, reason: "locked" as const }
		}
		const ciphertext = combined.subarray(0, combined.length - 16)
		const tag = combined.subarray(combined.length - 16)
		for (const key of keyBuffers) {
			try {
				const decipher = createDecipheriv("aes-256-gcm", key, iv)
				decipher.setAAD(Buffer.from(aad, "utf8"))
				decipher.setAuthTag(tag)
				const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
					"utf8",
				)
				return { ok: true as const, value: plain }
			} catch {
				// Try the next key.
			}
		}
		return { ok: false as const, reason: "locked" as const }
	}
	return { seal, open, isSealed }
}

const TARGET = "https://tools.example/mcp"
const OAUTH_PROFILE = {
	server_url: TARGET,
	issuer: "https://auth.example",
	resource: TARGET,
	authorization_endpoint: "https://auth.example/authorize",
	token_endpoint: "https://auth.example/token",
	client_id: "client-id",
	client_secret: "super-secret-client-secret",
	client_auth: "client_secret_basic" as const,
}

describe("CustodyCipher seam", () => {
	it("reopens the released provider credential table without changing held secrets", async () => {
		const db = makeCustodyDatabase()
		const scope = "model-provider-credentials"
		const cipher = makeAesGcmCipher({ keys: ["released-staging-fixture-key"] })
		const active = ProviderCredentialId.make(`pcrd_${"01".repeat(16)}`)
		const revoked = ProviderCredentialId.make(`pcrd_${"02".repeat(16)}`)
		const otherWorkspace = WorkspaceId.make(`ws_${"03".repeat(16)}`)
		const createdAt = "2026-11-29T15:00:00.000Z"
		const secret = "fixture-provider-key"
		const sealed = cipher.seal(secret, `provider_credential:${scope}:${active}`)
		const requests: Array<Request> = []
		const network: typeof fetch = async (input, init) => {
			requests.push(new Request(input, init))
			return new Response("ok")
		}
		let now = Date.parse("2026-12-07T13:28:00.000Z")
		try {
			// The SQLite table and ciphertext key match the server v0.0.2 writer.
			db.sql.exec(`CREATE TABLE provider_credentials (
				id TEXT PRIMARY KEY, provider TEXT NOT NULL, display_name TEXT NOT NULL,
				created_at TEXT NOT NULL, secret TEXT
			)`)
			db.sql.exec(
				`INSERT INTO provider_credentials VALUES (?, 'openai', 'Reading room', ?, ?),
				(?, 'openai', 'Revoked key', ?, NULL)`,
				active,
				createdAt,
				sealed,
				revoked,
				createdAt,
			)
			const originalColumns = Array.from(db.sql.exec("PRAGMA table_info(provider_credentials)"))
			db.failAt("UPDATE provider_credentials SET updated_at = created_at")
			expect(() => makeProviderCredentials(db.sql, network, () => now, { cipher, scope })).toThrow(
				"stopped at UPDATE provider_credentials SET updated_at = created_at",
			)
			expect(Array.from(db.sql.exec("PRAGMA table_info(provider_credentials)"))).toEqual(
				originalColumns,
			)
			const store = makeProviderCredentials(db.sql, network, () => now, { cipher, scope })
			const credential = {
				id: active,
				type: "provider_credential",
				provider: "openai",
				display_name: "Reading room",
				source: "curated",
				base_url: null,
				format: null,
				metadata: {},
				created_at: createdAt,
				updated_at: createdAt,
			}
			expect(store.list(null, 10)).toEqual({ data: [credential], next_page: null })
			expect(store.get(active, otherWorkspace)).toBeNull()
			expect(store.get(revoked)).toBeNull()
			expect(
				store.create(
					revoked,
					"openai",
					"No reuse",
					{},
					Redacted.make("replacement"),
					"different-request",
				),
			).toBeNull()
			const route = "https://api.openai.com/v1/responses"
			const dispatched = await store.dispatch(
				active,
				"openai",
				new Request(route, { method: "POST" }),
			)
			expect(dispatched.status).toBe(200)
			expect(requests.map((value) => value.headers.get("authorization"))).toEqual([
				`Bearer ${secret}`,
			])
			expect(
				Array.from(db.sql.exec("SELECT secret FROM provider_credentials WHERE id = ?", active)),
			).toEqual([{ secret: sealed }])
			expect(store.update(active, { metadata: { room: "reading" } })).toEqual({
				status: "updated",
				credential: {
					...credential,
					updated_at: new Date(now).toISOString(),
					metadata: { room: "reading" },
				},
			})
			now += 1000
			const reopened = makeProviderCredentials(db.sql, network, () => now, { cipher, scope })
			expect(reopened.get(active)).toEqual({
				...credential,
				updated_at: new Date(now - 1000).toISOString(),
				metadata: { room: "reading" },
			})
		} finally {
			db.close()
		}
	})

	it("encrypts SecretCustody, OAuthGrantStore, OAuthAuthorizations, and ProviderCredentials at rest without leaking plaintext", async () => {
		const db = makeCustodyDatabase()
		const cipher = makeAesGcmCipher({ keys: ["key-v1"] })
		const encryption = { cipher, scope: "vlt_01" }
		const now = 1000
		const custody = makeSecretCustody(db.sql, undefined, encryption)
		const grants = makeOAuthGrantStore(db.sql, custody, encryption)
		const attempts = makeOAuthAuthorizations(db.sql, grants, () => now, encryption)
		const providers = makeProviderCredentials(
			db.sql,
			async () => new Response("ok"),
			() => now,
			{ cipher, scope: "provider-credentials" },
		)

		expect(custody.put("cred_1", exactToken("secret-static-token", TARGET), "create")).toEqual({
			refused: null,
		})
		const epoch = attempts.begin(
			"att_1",
			"cred_1",
			{
				profile: OAUTH_PROFILE,
				scope: "tools:read",
				issParameterSupported: true,
				redirect: "https://app.example/cb",
			},
			{
				nonce: "nonce-secret",
				state: "state-secret",
				browser: "browser-secret",
				redirect: "https://app.example/cb",
				verifier: "pkce-verifier-secret",
				admitted: () => true,
			},
		)
		expect(epoch).not.toBeNull()
		expect(
			grants.commitAuthorization("cred_1", epoch!, {
				access_token: "oauth-access-secret",
				refresh_token: "oauth-refresh-secret",
				expires_at: 99_999,
				scope: "tools:read",
			}),
		).toBe(true)

		const providerId = ProviderCredentialId.make(`pcrd_${"01".repeat(16)}`)
		expect(
			providers.create(
				providerId,
				"openai",
				"Primary",
				{},
				Redacted.make("sk-provider-secret"),
				null,
			),
		).not.toBeNull()

		const rawDump = JSON.stringify([
			Array.from(db.sql.exec("SELECT secret FROM secrets")),
			Array.from(db.sql.exec("SELECT grant FROM oauth_grants")),
			Array.from(db.sql.exec("SELECT record FROM oauth_authorizations_v1")),
			Array.from(db.sql.exec("SELECT secret FROM provider_credentials")),
		])
		expect(rawDump).not.toContain("secret-static-token")
		expect(rawDump).not.toContain("oauth-access-secret")
		expect(rawDump).not.toContain("oauth-refresh-secret")
		expect(rawDump).not.toContain("super-secret-client-secret")
		expect(rawDump).not.toContain("pkce-verifier-secret")
		expect(rawDump).not.toContain("sk-provider-secret")

		expect(custody.read("cred_1")?.token).toBe("secret-static-token")
		const grant = grants.read("cred_1")
		expect(grant.type).toBe("held")
		if (grant.type === "held") {
			expect(grant.grant.access_token).toBe("oauth-access-secret")
		}
		const dispatched = await providers.dispatch(
			providerId,
			"openai",
			new Request("https://api.openai.com/v1/responses", { method: "POST" }),
		)
		expect(dispatched.status).toBe(200)
		db.close()
	})

	it("fails closed on locked rows without destroying OAuth grants, then recovers when the key returns", async () => {
		const db = makeCustodyDatabase()
		const keyV1 = makeAesGcmCipher({ keys: ["key-v1"] })
		const wrongKey = makeAesGcmCipher({ keys: ["key-wrong"] })
		const scope = "vlt_locked"

		const writerCustody = makeSecretCustody(db.sql, undefined, { cipher: keyV1, scope })
		const writerGrants = makeOAuthGrantStore(db.sql, writerCustody, { cipher: keyV1, scope })
		writerCustody.put("cred_1", exactToken("static-tok", TARGET), "create")
		const epoch = writerGrants.beginAuthorization("cred_1", OAUTH_PROFILE)!
		expect(
			writerGrants.commitAuthorization("cred_1", epoch, {
				access_token: "live-access-token",
				refresh_token: "live-refresh-token",
				expires_at: 99_999,
				scope: "tools:read",
			}),
		).toBe(true)

		const lockedCustody = makeSecretCustody(db.sql, undefined, { cipher: wrongKey, scope })
		const lockedGrants = makeOAuthGrantStore(db.sql, lockedCustody, { cipher: wrongKey, scope })
		const lockedCredentials = makeOAuthCredentials(lockedCustody, lockedGrants, {
			fetch: async () => new Response("unexpected", { status: 500 }),
			now: () => 5000,
			live: async () => true,
			retain: () => {},
		})

		expect(lockedCustody.read("cred_1")).toBeNull()
		expect(lockedCustody.locked("cred_1")).toBe(true)
		expect(lockedGrants.read("cred_1")).toEqual({ type: "locked" })
		expect(lockedCredentials.status("cred_1")).toEqual({
			state: "unavailable",
			expires_at: null,
			issuer: null,
			server_url: null,
		})
		expect(await lockedCredentials.resolve("cred_1", TARGET)).toEqual({
			refused: CREDENTIAL_LOCKED_MESSAGE,
			kind: "authentication",
		})
		expect(() =>
			lockedCustody.put("cred_1", exactToken("overwrite-attempt", TARGET), "replace"),
		).toThrow(CREDENTIAL_LOCKED_MESSAGE)

		const machine = makeMachineFetch(lockedCustody, async () => new Response("nope"))
		const machineRes = await machine(
			new Request(TARGET, { headers: { [CREDENTIAL_HEADER]: "cred_1" } }),
		)
		expect(machineRes.status).toBe(403)
		expect(await machineRes.text()).toBe(CREDENTIAL_LOCKED_MESSAGE)

		const mcp = makeVaultMcp(lockedCustody)
		expect(await mcp.list("cred_1", "sesn_1", TARGET, 4096, "call_1")).toEqual({
			ok: false,
			kind: "authentication",
			message: CREDENTIAL_LOCKED_MESSAGE,
		})

		const restoredCustody = makeSecretCustody(db.sql, undefined, { cipher: keyV1, scope })
		const restoredGrants = makeOAuthGrantStore(db.sql, restoredCustody, { cipher: keyV1, scope })
		const restoredCredentials = makeOAuthCredentials(restoredCustody, restoredGrants, {
			fetch: async () => new Response("unexpected", { status: 500 }),
			now: () => 5000,
			live: async () => true,
			retain: () => {},
		})
		expect(restoredCredentials.status("cred_1").state).toBe("connected")
		const lease = await restoredCredentials.resolve("cred_1", TARGET)
		expect("held" in lease && lease.held.token).toBe("live-access-token")

		const providerId = ProviderCredentialId.make(`pcrd_${"02".repeat(16)}`)
		const writerProviders = makeProviderCredentials(
			db.sql,
			async () => new Response("ok"),
			() => 1000,
			{ cipher: keyV1, scope: "provider-credentials" },
		)
		writerProviders.create(providerId, "openai", "Key", {}, Redacted.make("sk-live"), null)
		const lockedProviders = makeProviderCredentials(
			db.sql,
			async () => new Response("unexpected"),
			() => 1000,
			{ cipher: wrongKey, scope: "provider-credentials" },
		)
		const lockedProviderRes = await lockedProviders.dispatch(
			providerId,
			"openai",
			new Request("https://api.openai.com/v1/responses", { method: "POST" }),
		)
		expect(lockedProviderRes.status).toBe(503)
		expect(await lockedProviderRes.text()).toBe(CREDENTIAL_LOCKED_MESSAGE)

		let upstreamCalled = false
		const repoFetch = withRepositoryCredentials({
			repositories: () => [
				{ id: "repo_1", url: "https://github.com/acme/private.git", access: "read_only" },
			],
			token: () => ({ locked: true }),
			baseUrl: null,
			fetch: async () => {
				upstreamCalled = true
				return new Response("ok")
			},
		})
		const repoRes = await repoFetch(
			new Request("https://github.com/acme/private.git/info/refs?service=git-upload-pack"),
		)
		expect(repoRes.status).toBe(503)
		expect(await repoRes.text()).toBe(CREDENTIAL_LOCKED_MESSAGE)
		expect(upstreamCalled).toBe(false)
		db.close()
	})

	it("rewraps plaintext rows direction-safely, skips downgrade in decrypt_only mode, and supports key rotation", () => {
		const db = makeCustodyDatabase()
		const scope = "vlt_rewrap"
		const plainCustody = makeSecretCustody(db.sql)
		const plainGrants = makeOAuthGrantStore(db.sql, plainCustody)
		plainCustody.put("cred_1", exactToken("legacy-secret", TARGET), "create")
		const epoch = plainGrants.beginAuthorization("cred_1", OAUTH_PROFILE)!
		plainGrants.commitAuthorization("cred_1", epoch, {
			access_token: "legacy-oauth-access",
			refresh_token: "legacy-oauth-refresh",
			expires_at: 99_999,
			scope: "tools:read",
		})

		const v1 = makeAesGcmCipher({ keys: ["key-v1"] })
		const v1Custody = makeSecretCustody(db.sql, undefined, { cipher: v1, scope })
		const v1Grants = makeOAuthGrantStore(db.sql, v1Custody, { cipher: v1, scope })
		expect(sumRewrapResults([v1Custody.rewrap("seal"), v1Grants.rewrap("seal")])).toEqual({
			updated: 2,
			skipped: 0,
			locked: 0,
		})
		expect(sumRewrapResults([v1Custody.rewrap("seal"), v1Grants.rewrap("seal")])).toEqual({
			updated: 0,
			skipped: 2,
			locked: 0,
		})

		const decryptOnly = makeAesGcmCipher({ keys: ["key-v1"], mode: "decrypt_only" })
		const decryptOnlyCustody = makeSecretCustody(db.sql, undefined, { cipher: decryptOnly, scope })
		expect(decryptOnlyCustody.rewrap("seal")).toEqual({ updated: 0, skipped: 1, locked: 0 })
		const rawAfterDecryptOnly = JSON.stringify(
			Array.from(db.sql.exec("SELECT secret FROM secrets")),
		)
		expect(rawAfterDecryptOnly).not.toContain("legacy-secret")

		const v2WithV1 = makeAesGcmCipher({ keys: ["key-v2", "key-v1"] })
		const rotCustody = makeSecretCustody(db.sql, undefined, { cipher: v2WithV1, scope })
		const rotGrants = makeOAuthGrantStore(db.sql, rotCustody, { cipher: v2WithV1, scope })
		expect(sumRewrapResults([rotCustody.rewrap("rotate"), rotGrants.rewrap("rotate")])).toEqual({
			updated: 2,
			skipped: 0,
			locked: 0,
		})

		const v2Only = makeAesGcmCipher({ keys: ["key-v2"] })
		const v2Custody = makeSecretCustody(db.sql, undefined, { cipher: v2Only, scope })
		const v2Grants = makeOAuthGrantStore(db.sql, v2Custody, { cipher: v2Only, scope })
		expect(v2Custody.read("cred_1")?.token).toBe("legacy-secret")
		expect(v2Grants.read("cred_1").type).toBe("held")

		const sealed = v2Only.seal("plain-val", "aad:1")
		expect(rewrapCustodyValue(v2Only, sealed, "aad:1", "open")).toEqual({
			status: "updated",
			value: "plain-val",
		})
		db.close()
	})

	it("expires due OAuth authorization attempts and reschedules remaining attempts when the Connection alarm runs", async () => {
		const db = makeCustodyDatabase()
		let now = 1000
		const custody = makeSecretCustody(db.sql)
		const grants = makeOAuthGrantStore(db.sql, custody)
		const attempts = makeOAuthAuthorizations(db.sql, grants, () => now)

		custody.put("cred_expired", exactToken("tok-1", TARGET), "create")
		custody.put("cred_active", exactToken("tok-2", TARGET), "create")
		attempts.begin(
			"att_expired",
			"cred_expired",
			{
				profile: OAUTH_PROFILE,
				scope: "tools:read",
				issParameterSupported: false,
				redirect: "https://app.example/cb",
			},
			{
				nonce: "n1",
				state: "s1",
				browser: "b1",
				redirect: "https://app.example/cb",
				verifier: "v1",
				admitted: () => true,
			},
		)

		now = 200_000
		attempts.begin(
			"att_active",
			"cred_active",
			{
				profile: OAUTH_PROFILE,
				scope: "tools:read",
				issParameterSupported: false,
				redirect: "https://app.example/cb",
			},
			{
				nonce: "n2",
				state: "s2",
				browser: "b2",
				redirect: "https://app.example/cb",
				verifier: "v2",
				admitted: () => true,
			},
		)

		// Advance past att_expired (expires at 301_000) but before att_active (expires at 500_000).
		now = 350_000
		let scheduled: number | null = null
		await Effect.runPromise(
			runAttemptExpiryAlarm(attempts, {
				getAlarm: async () => scheduled,
				setAlarm: async (time) => {
					scheduled = typeof time === "number" ? time : time.getTime()
				},
			}),
		)

		const remainingIds = Array.from(db.sql.exec("SELECT id FROM oauth_authorizations_v1")).map(
			(row) => (row as { id: string }).id,
		)
		expect(remainingIds).toEqual(["att_active"])
		expect(scheduled).toBe(500_000)
		db.close()
	})
})
