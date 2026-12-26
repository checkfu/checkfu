import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { getWorkerExport } from "alchemy/Workers/Worker"
import { initializeAlarmCallbacks } from "alchemy/Workers/Workerd/AlarmCallback"
import type * as Context from "effect/Context"
import * as ConfigProvider from "effect/ConfigProvider"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import { OAuthClientId, ProviderCredentialId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "vitest"
import { ApiWorker } from "../src/Api.ts"
import {
	Connection,
	ConnectionLive,
	ConnectionNetwork,
	rewrapPlaintextProviderCredentials,
	rewrapPlaintextVaultCustody,
	runAttemptExpiryAlarm,
} from "../src/Connection/Connection.do.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../src/Connection/ProviderCredentialRegistry.ts"
import {
	CREDENTIAL_LOCKED_MESSAGE,
	CustodyCipher,
	VAULT_ENCRYPTION_ENVELOPE_PREFIX,
	VAULT_ENCRYPTION_KEYS_ENV,
	VAULT_ENCRYPTION_KEY_MISSING_MESSAGE,
	canSealCustody,
	makeAesGcmCustodyCipher,
	parseVaultEncryptionKeys,
	plaintextCustodyCipher,
	rewrapCustodyValue,
	sumRewrapResults,
	unconfiguredCustodyCipher,
} from "../src/Connection/CustodyCipher.ts"
import type { CustodyCipherService } from "../src/Connection/CustodyCipher.ts"
import {
	CustodyCipherLive,
	CustodyCipherTest,
	VaultEncryptionSecret,
	vaultEncryptionEnv,
} from "../src/Connection/CustodyCipherLive.ts"
import { makeMachineFetch } from "../src/Connection/MachineFetch.ts"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import type { ConnectSignIn } from "../src/Connection/OAuthClientRegistry.ts"
import { makeConnectSignIns } from "../src/Connection/OAuthClients.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeProviderCredentials } from "../src/Connection/ProviderCredentials.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"
import { withRepositoryCredentials } from "../src/Workspace/Repositories.ts"
import { rewrapPlaintextRepositoryTokens } from "../src/Workspace/SessionWorkspace.do.ts"
import type { WorkspaceTokenKvStore } from "../src/Workspace/SessionWorkspace.do.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"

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
			return { ok: true as const, value: stored, primary: true }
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
		for (const [index, key] of keyBuffers.entries()) {
			try {
				const decipher = createDecipheriv("aes-256-gcm", key, iv)
				decipher.setAAD(Buffer.from(aad, "utf8"))
				decipher.setAuthTag(tag)
				const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
					"utf8",
				)
				return { ok: true as const, value: plain, primary: index === 0 }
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
		const plainEncryption = { cipher: plaintextCustodyCipher, scope }
		const plainCustody = makeSecretCustody(db.sql, undefined, plainEncryption)
		const plainGrants = makeOAuthGrantStore(db.sql, plainCustody, plainEncryption)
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
		expect(sumRewrapResults([rotCustody.rewrap("rotate"), rotGrants.rewrap("rotate")])).toEqual({
			updated: 0,
			skipped: 2,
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
		const encryption = testCustodyEncryption()
		const custody = makeSecretCustody(db.sql, undefined, encryption)
		const grants = makeOAuthGrantStore(db.sql, custody, encryption)
		const attempts = makeOAuthAuthorizations(db.sql, grants, () => now, encryption)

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

	it("refuses to store credentials when no vault encryption key is configured", () => {
		const defaultCipher = Effect.runSync(CustodyCipher)
		expect(() => defaultCipher.seal("top-secret-token", "secret:vault:cred_1")).toThrow(
			/vault encryption key/iu,
		)

		const db = makeCustodyDatabase()
		try {
			const custody = makeSecretCustody(db.sql)
			expect(() => custody.put("cred_1", exactToken("raw-token-123", TARGET), "create")).toThrow(
				/vault encryption key/iu,
			)
			expect(db.rows().secrets).toEqual([])

			const providers = makeProviderCredentials(db.sql, globalThis.fetch, Date.now)
			expect(() =>
				providers.create(
					ProviderCredentialId.make(`pcrd_${"aa".repeat(16)}`),
					"openai",
					"unconfigured-key",
					{},
					Redacted.make("sk-should-never-store"),
					"sk-...store",
				),
			).toThrow(/vault encryption key/iu)
		} finally {
			db.close()
		}
	})

	it("seals, opens, rotates, and refuses empty keys with the built-in AES-256-GCM custody cipher", () => {
		expect(parseVaultEncryptionKeys(" key-2 , , key-1 , key-2 ")).toEqual(["key-2", "key-1"])
		expect(parseVaultEncryptionKeys(null)).toEqual([])

		const emptyCipher = makeAesGcmCustodyCipher({ keys: [] })
		expect(() => emptyCipher.seal("secret", "aad")).toThrow(/vault encryption key/iu)

		const v1 = makeAesGcmCustodyCipher({ keys: ["stage-secret-v1"] })
		const sealed = v1.seal("super-secret-value", "secret:vault_1:cred_1")
		expect(sealed.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)).toBe(true)
		expect(sealed).not.toContain("super-secret-value")
		expect(v1.isSealed(sealed)).toBe(true)
		expect(v1.open(sealed, "secret:vault_1:cred_1")).toEqual({
			ok: true,
			value: "super-secret-value",
			primary: true,
		})
		// Wrong AAD fails closed.
		expect(v1.open(sealed, "secret:vault_1:cred_other")).toEqual({ ok: false, reason: "locked" })
		const at = sealed.lastIndexOf(":") + 2
		const tampered = `${sealed.slice(0, at)}${sealed[at] === "A" ? "B" : "A"}${sealed.slice(at + 1)}`
		expect(v1.open(tampered, "secret:vault_1:cred_1")).toEqual({ ok: false, reason: "locked" })
		// Wrong key fails closed.
		const wrong = makeAesGcmCustodyCipher({ keys: ["wrong-secret"] })
		expect(wrong.open(sealed, "secret:vault_1:cred_1")).toEqual({ ok: false, reason: "locked" })

		// Key rotation: decrypts with previous key and rewraps under active key.
		const v2 = makeAesGcmCustodyCipher({ keys: ["stage-secret-v2", "stage-secret-v1"] })
		expect(v2.open(sealed, "secret:vault_1:cred_1")).toEqual({
			ok: true,
			value: "super-secret-value",
			primary: false,
		})
		const rotated = rewrapCustodyValue(v2, sealed, "secret:vault_1:cred_1", "rotate")
		expect(rotated.status).toBe("updated")
		if (rotated.status === "updated") {
			const v2Only = makeAesGcmCustodyCipher({ keys: ["stage-secret-v2"] })
			expect(v2Only.open(rotated.value, "secret:vault_1:cred_1")).toEqual({
				ok: true,
				value: "super-secret-value",
				primary: true,
			})
			expect(rewrapCustodyValue(v2, rotated.value, "secret:vault_1:cred_1", "rotate")).toEqual({
				status: "skipped",
			})
		}
	})

	it("automatically rewraps legacy plaintext rows across vault tables and provider credentials on first open", async () => {
		const db = makeCustodyDatabase()
		const vaultScope = "vlt_legacy_upgrade"
		const providerScope = "provider-credentials"
		const now = 10_000
		const plainVault = { cipher: plaintextCustodyCipher, scope: vaultScope }
		const plainProviders = { cipher: plaintextCustodyCipher, scope: providerScope }
		const foreignCipher = makeAesGcmCustodyCipher({ keys: ["foreign-key"] })
		const activeCipher = makeAesGcmCustodyCipher({ keys: ["stage-upgrade-key"] })
		const providerId = ProviderCredentialId.make(`pcrd_${"11".repeat(16)}`)
		const lockedProviderId = ProviderCredentialId.make(`pcrd_${"22".repeat(16)}`)
		const sentHeaders: Array<string | null> = []
		const network: typeof fetch = async (input, init) => {
			sentHeaders.push(new Request(input, init).headers.get("authorization"))
			return new Response("ok")
		}
		try {
			// Seed legacy plaintext rows in secrets, oauth_grants, oauth_authorizations_v1, and provider_credentials.
			const legacyCustody = makeSecretCustody(db.sql, undefined, plainVault)
			const legacyGrants = makeOAuthGrantStore(db.sql, legacyCustody, plainVault)
			const legacyAttempts = makeOAuthAuthorizations(db.sql, legacyGrants, () => now, plainVault)
			const legacyProviderStore = makeProviderCredentials(
				db.sql,
				network,
				() => now,
				plainProviders,
			)

			legacyCustody.put("cred_legacy", exactToken("legacy-plain-token", TARGET), "create")
			const epoch = legacyAttempts.begin(
				"att_legacy",
				"cred_legacy",
				{
					profile: OAUTH_PROFILE,
					scope: "tools:read",
					issParameterSupported: true,
					redirect: "https://app.example/cb",
				},
				{
					nonce: "legacy-nonce",
					state: "legacy-state",
					browser: "legacy-browser",
					redirect: "https://app.example/cb",
					verifier: "legacy-pkce-verifier",
					admitted: () => true,
				},
			)
			expect(epoch).not.toBeNull()
			expect(
				legacyGrants.commitAuthorization("cred_legacy", epoch!, {
					access_token: "legacy-oauth-access",
					refresh_token: "legacy-oauth-refresh",
					expires_at: 99_999,
					scope: "tools:read",
				}),
			).toBe(true)
			legacyProviderStore.create(
				providerId,
				"openai",
				"Legacy Provider Key",
				{},
				Redacted.make("sk-legacy-provider-plain"),
				null,
			)

			// Seed locked rows encrypted under an unavailable key so we prove they remain intact.
			const foreignCustody = makeSecretCustody(db.sql, undefined, {
				cipher: foreignCipher,
				scope: vaultScope,
			})
			foreignCustody.put("cred_locked", exactToken("locked-secret-token", TARGET), "create")
			const lockedRawSecret = (
				Array.from(
					db.sql.exec("SELECT secret FROM secrets WHERE credential_id = ?", "cred_locked"),
				)[0] as { secret: string }
			).secret
			const foreignProviders = makeProviderCredentials(db.sql, network, () => now, {
				cipher: foreignCipher,
				scope: providerScope,
			})
			foreignProviders.create(
				lockedProviderId,
				"openai",
				"Locked Provider Key",
				{},
				Redacted.make("sk-locked-provider"),
				null,
			)
			const lockedRawProvider = (
				Array.from(
					db.sql.exec("SELECT secret FROM provider_credentials WHERE id = ?", lockedProviderId),
				)[0] as { secret: string }
			).secret

			// Unconfigured and plaintext ciphers do not seal or write.
			expect(canSealCustody(unconfiguredCustodyCipher)).toBe(false)
			expect(canSealCustody(plaintextCustodyCipher)).toBe(false)
			expect(canSealCustody(activeCipher)).toBe(true)
			expect(
				rewrapPlaintextVaultCustody(db.sql, {
					cipher: unconfiguredCustodyCipher,
					scope: vaultScope,
				}),
			).toEqual({ updated: 0, skipped: 0, locked: 0 })
			expect(
				rewrapPlaintextProviderCredentials(db.sql, {
					cipher: unconfiguredCustodyCipher,
					scope: providerScope,
				}),
			).toEqual({ updated: 0, skipped: 0, locked: 0 })

			// First open with AES-256-GCM upgrades all legacy plaintext rows in place.
			expect(
				rewrapPlaintextVaultCustody(db.sql, { cipher: activeCipher, scope: vaultScope }),
			).toEqual({ updated: 3, skipped: 0, locked: 1 })
			expect(
				rewrapPlaintextProviderCredentials(db.sql, {
					cipher: activeCipher,
					scope: providerScope,
				}),
			).toEqual({ updated: 1, skipped: 0, locked: 1 })

			// Verify raw SQLite rows are all enc:v1: with zero plaintext leakage and locked rows untouched.
			const secretRows = Array.from(
				db.sql.exec("SELECT credential_id, secret FROM secrets"),
			) as Array<{
				credential_id: string
				secret: string
			}>
			const grantRows = Array.from(
				db.sql.exec("SELECT credential_id, grant FROM oauth_grants"),
			) as Array<{
				credential_id: string
				grant: string
			}>
			const attemptRows = Array.from(
				db.sql.exec("SELECT id, record FROM oauth_authorizations_v1"),
			) as Array<{ id: string; record: string }>
			const providerRows = Array.from(
				db.sql.exec("SELECT id, secret FROM provider_credentials WHERE secret IS NOT NULL"),
			) as Array<{ id: string; secret: string }>

			for (const row of secretRows) {
				expect(row.secret.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)).toBe(true)
			}
			for (const row of grantRows) {
				expect(row.grant.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)).toBe(true)
			}
			for (const row of attemptRows) {
				expect(row.record.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)).toBe(true)
			}
			for (const row of providerRows) {
				expect(row.secret.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)).toBe(true)
			}
			expect(secretRows.find((r) => r.credential_id === "cred_locked")?.secret).toBe(
				lockedRawSecret,
			)
			expect(providerRows.find((r) => r.id === lockedProviderId)?.secret).toBe(lockedRawProvider)

			const rawDump = JSON.stringify([secretRows, grantRows, attemptRows, providerRows])
			expect(rawDump).not.toContain("legacy-plain-token")
			expect(rawDump).not.toContain("legacy-oauth-access")
			expect(rawDump).not.toContain("legacy-oauth-refresh")
			expect(rawDump).not.toContain("legacy-pkce-verifier")
			expect(rawDump).not.toContain("sk-legacy-provider-plain")

			// Second pass performs zero SQL UPDATE writes and skips already-sealed rows.
			let updateCount = 0
			const countingSql = {
				exec: (query: string, ...bindings: ReadonlyArray<string | number | null>) => {
					if (/^\s*UPDATE\b/iu.test(query)) {
						updateCount += 1
					}
					return db.sql.exec(query, ...bindings)
				},
				transaction: <A>(run: () => A) => db.sql.transaction(run),
			}
			expect(
				rewrapPlaintextVaultCustody(countingSql, { cipher: activeCipher, scope: vaultScope }),
			).toEqual({ updated: 0, skipped: 3, locked: 1 })
			expect(
				rewrapPlaintextProviderCredentials(countingSql, {
					cipher: activeCipher,
					scope: providerScope,
				}),
			).toEqual({ updated: 0, skipped: 1, locked: 1 })
			expect(updateCount).toBe(0)

			// Rewrapped rows remain fully readable and dispatchable under the active cipher.
			const upgradedCustody = makeSecretCustody(db.sql, undefined, {
				cipher: activeCipher,
				scope: vaultScope,
			})
			const upgradedGrants = makeOAuthGrantStore(db.sql, upgradedCustody, {
				cipher: activeCipher,
				scope: vaultScope,
			})
			const upgradedProviders = makeProviderCredentials(db.sql, network, () => now, {
				cipher: activeCipher,
				scope: providerScope,
			})
			expect(upgradedCustody.read("cred_legacy")?.token).toBe("legacy-plain-token")
			expect(upgradedGrants.read("cred_legacy")).toMatchObject({
				type: "held",
				grant: { access_token: "legacy-oauth-access", refresh_token: "legacy-oauth-refresh" },
			})
			const response = await upgradedProviders.dispatch(
				providerId,
				"openai",
				new Request("https://api.openai.com/v1/responses", { method: "POST" }),
			)
			expect(response.status).toBe(200)
			expect(sentHeaders).toEqual(["Bearer sk-legacy-provider-plain"])
		} finally {
			db.close()
		}
	})

	it("automatically upgrades plaintext SessionWorkspace repository token entries and stays idempotent", () => {
		const sessionId = "sesn_repo_upgrade"
		const activeCipher = makeAesGcmCustodyCipher({ keys: ["workspace-stage-key"] })
		const foreignCipher = makeAesGcmCustodyCipher({ keys: ["workspace-other-key"] })
		const sealedExisting = activeCipher.seal(
			"ghp_already_sealed",
			`repo_token:${sessionId}:repo_sealed`,
		)
		const lockedExisting = foreignCipher.seal(
			"ghp_locked_other_key",
			`repo_token:${sessionId}:repo_locked`,
		)

		const store = new Map<string, unknown>([
			["token:repo_plain", "ghp_legacy_plaintext"],
			["token:repo_sealed", sealedExisting],
			["token:repo_locked", lockedExisting],
			["environment-config", { type: "cloud" }],
		])
		let putCalls = 0
		const kv: WorkspaceTokenKvStore = {
			get: <A>(key: string) => store.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				putCalls += 1
				store.set(key, value)
			},
			list: <A = unknown>(options?: { readonly prefix?: string }) => {
				const prefix = options?.prefix ?? ""
				return Array.from(store.entries()).filter(([key]) => key.startsWith(prefix)) as Array<
					readonly [string, A]
				>
			},
		}

		// Unconfigured cipher does nothing.
		expect(rewrapPlaintextRepositoryTokens(kv, sessionId, unconfiguredCustodyCipher)).toEqual({
			updated: 0,
			skipped: 0,
			locked: 0,
		})
		expect(putCalls).toBe(0)

		// First pass seals only the plaintext token entry.
		expect(rewrapPlaintextRepositoryTokens(kv, sessionId, activeCipher)).toEqual({
			updated: 1,
			skipped: 1,
			locked: 1,
		})
		expect(putCalls).toBe(1)

		const upgraded = store.get("token:repo_plain")
		expect(typeof upgraded).toBe("string")
		expect((upgraded as string).startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)).toBe(true)
		expect(upgraded).not.toContain("ghp_legacy_plaintext")
		expect(activeCipher.open(upgraded as string, `repo_token:${sessionId}:repo_plain`)).toEqual({
			ok: true,
			value: "ghp_legacy_plaintext",
			primary: true,
		})
		expect(store.get("token:repo_sealed")).toBe(sealedExisting)
		expect(store.get("token:repo_locked")).toBe(lockedExisting)
		expect(store.get("environment-config")).toEqual({ type: "cloud" })

		// Second pass performs zero writes.
		expect(rewrapPlaintextRepositoryTokens(kv, sessionId, activeCipher)).toEqual({
			updated: 0,
			skipped: 2,
			locked: 1,
		})
		expect(putCalls).toBe(1)

		// Discarded workspaces are skipped without writing.
		store.set("token:repo_after_discard", "ghp_should_not_touch")
		store.set("discarded", true)
		expect(rewrapPlaintextRepositoryTokens(kv, sessionId, activeCipher)).toEqual({
			updated: 0,
			skipped: 0,
			locked: 0,
		})
		expect(putCalls).toBe(1)
	})

	it("provides a working CustodyCipherTest layer, VaultEncryptionSecret resource, and optional vaultEncryptionEnv", () => {
		expect(VaultEncryptionSecret).toBeDefined()
		expect(() => unconfiguredCustodyCipher.seal("secret", "aad")).toThrow(
			VAULT_ENCRYPTION_KEY_MISSING_MESSAGE,
		)
		expect(unconfiguredCustodyCipher.isSealed("enc:v1:abc:def")).toBe(true)
		expect(unconfiguredCustodyCipher.open("enc:v1:abc:def", "aad")).toEqual({
			ok: false,
			reason: "locked",
		})
		expect(unconfiguredCustodyCipher.open("legacy-plain", "aad")).toEqual({
			ok: true,
			value: "legacy-plain",
			primary: true,
		})

		const testCipher = Effect.runSync(CustodyCipher.pipe(Effect.provide(CustodyCipherTest)))
		const sealed = testCipher.seal("hello", "aad:test")
		expect(sealed.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)).toBe(true)
		expect(testCipher.open(sealed, "aad:test")).toEqual({ ok: true, value: "hello", primary: true })

		const emptyEnv = Effect.runSync(
			vaultEncryptionEnv.pipe(
				Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
			),
		)
		expect(emptyEnv).toEqual({})

		const configuredEnv = Effect.runSync(
			vaultEncryptionEnv.pipe(
				Effect.provideService(
					ConfigProvider.ConfigProvider,
					ConfigProvider.fromEnv({ env: { [VAULT_ENCRYPTION_KEYS_ENV]: "key-2,key-1" } }),
				),
			),
		)
		expect(VAULT_ENCRYPTION_KEYS_ENV in configuredEnv).toBe(true)
		const value = configuredEnv[VAULT_ENCRYPTION_KEYS_ENV]
		expect(value !== undefined && Redacted.value(value)).toBe("key-2,key-1")
	})

	it("reports canSealCustody accurately for decrypt_only and CustodyCipherLive, and keeps legacy Connection DO reads/erases + bounded judgment safe", async () => {
		const decryptOnly = makeAesGcmCustodyCipher({ keys: ["key-v1"], mode: "decrypt_only" })
		expect(canSealCustody(decryptOnly)).toBe(false)

		let capturedCipher: CustodyCipherService | undefined
		let networkImpl: typeof fetch = async () => new Response("ok")
		const dummyNs = {
			getByName: () => ({ fetch: () => Promise.resolve(new Response("ok")) }),
			newUniqueId: () => ({ toString: () => "id" }),
			idFromName: (name: string) => ({ name, toString: () => name }),
			idFromString: (id: string) => ({ toString: () => id }),
			get: () => ({ fetch: () => Promise.resolve(new Response("ok")) }),
			jurisdiction: () => dummyNs,
		}
		const bootConnection = async (
			name: string,
			env: Readonly<Record<string, string>>,
			db: ReturnType<typeof makeCustodyDatabase>,
		) => {
			capturedCipher = undefined
			const worker = Cloudflare.Worker(
				`CustodyLiveTest_${name}`,
				{ main: import.meta.url },
				Effect.gen(function* () {
					capturedCipher = yield* CustodyCipher
					yield* Connection
					return { fetch: Effect.succeed(HttpServerResponse.empty()) }
				}).pipe(
					Effect.provide([
						ConnectionLive.pipe(
							Layer.provide(CustodyCipherLive),
							Layer.provide(
								Layer.succeed(ConnectionNetwork, (input, init) => networkImpl(input, init)),
							),
						),
						CustodyCipherLive,
					]),
				),
			)
			interface DoExport {
				readonly constructor: Effect.Effect<
					Effect.Effect<
						{
							readonly eraseSecret: (id: string) => Effect.Effect<void>
							readonly seal: () => Effect.Effect<void>
							readonly beginConnectSignIn: (attempt: ConnectSignIn) => Effect.Effect<boolean>
							readonly listProviderCredentials: (
								cursor: string | null,
								limit: number,
							) => Effect.Effect<{ readonly data: ReadonlyArray<{ readonly id: string }> }>
							readonly getProviderCredential: (
								id: ProviderCredentialId,
							) => Effect.Effect<{ readonly id: string } | null>
							readonly deleteProviderCredential: (
								id: ProviderCredentialId,
							) => Effect.Effect<boolean>
							readonly dispatchJudgment: (
								id: ProviderCredentialId,
								body: string,
							) => Effect.Effect<{ readonly status: number; readonly text: string }>
						},
						never,
						Cloudflare.DurableObjectState | RuntimeContext
					>,
					never,
					Cloudflare.DurableObjectState
				>
				readonly services: Context.Context<never>
			}
			const built = await getWorkerExport<DoExport>(
				{ entrypoint: worker, stack: { name: "test", stage: "test" }, exportName: "Connection" },
				{
					platform: Layer.mergeAll(SecureRandom.layerWebCrypto, Logger.layer([])),
					env: Effect.succeed({ Connection: dummyNs, [ApiWorker.LogicalId]: {}, ...env }),
				},
			).build(() => undefined)
			const rawState = {
				id: { name, toString: () => name },
				storage: {
					sql: {
						exec: (q: string, ...b: ReadonlyArray<string | number | null>) => db.sql.exec(q, ...b),
					},
					transactionSync: <A>(fn: () => A) => db.sql.transaction(fn),
					getAlarm: async () => null,
					setAlarm: async () => undefined,
				},
				waitUntil: () => undefined,
				blockConcurrencyWhile: <A>(fn: () => Promise<A>) => fn(),
				exports: {},
			} as unknown as Parameters<typeof initializeAlarmCallbacks>[0]
			const close = initializeAlarmCallbacks(rawState)
			try {
				const doState = Cloudflare.fromDurableObjectState(rawState)
				const run = <A>(
					effect: Effect.Effect<A, never, Cloudflare.DurableObjectState | RuntimeContext>,
				) =>
					Effect.runPromise(
						effect.pipe(
							Effect.provideService(Cloudflare.DurableObjectState, doState),
							Effect.provideService(RuntimeContext, built.runtimeContext),
							Effect.provideContext(built.export.services),
							Effect.provideContext(built.context),
						),
					)
				return { actor: await run(await run(built.export.constructor)), cipher: capturedCipher! }
			} finally {
				close()
			}
		}

		// 1) Zero-key CustodyCipherLive must report canSealCustody === false and allow legacy plaintext read/list/erase.
		const vaultDb = makeCustodyDatabase()
		const otherVaultDb = makeCustodyDatabase()
		const provDb = makeCustodyDatabase()
		const provId = ProviderCredentialId.make(`pcrd_${"33".repeat(16)}`)
		try {
			makeSecretCustody(vaultDb.sql, undefined, {
				cipher: plaintextCustodyCipher,
				scope: "vlt_zero",
			}).put("cred_legacy", exactToken("plain-tok", TARGET), "create")
			const vaultZero = await bootConnection("vlt_zero", {}, vaultDb)
			expect(canSealCustody(vaultZero.cipher)).toBe(false)
			await expect(
				Effect.runPromise(vaultZero.actor.eraseSecret("cred_legacy")),
			).resolves.toBeUndefined()

			// Archiving or deleting a vault seals it, which also ends the connect page sign-ins still open.
			const signIn = {
				id: "open",
				nonce: "nonce",
				verifier: "verifier",
				workspace_id: WorkspaceId.make("ws_default"),
				service: "tracker",
				oauth_client_id: OAuthClientId.make(`oac_${"0".repeat(32)}`),
				token_hash: "hash",
				return_url: null,
				redirect_uri: "https://app.example/callback",
				connect_expires_at: 9000,
				expires_at: 9000,
			}
			for (const [db, scope] of [
				[vaultDb, "vlt_zero"],
				[otherVaultDb, "vlt_other"],
			] as const) {
				const encryption = { cipher: plaintextCustodyCipher, scope }
				expect(makeConnectSignIns(db.sql, () => 1000, encryption).begin(signIn)).toBe(true)
			}
			const openSignIns = (db: typeof vaultDb) =>
				Array.from(db.sql.exec("SELECT id FROM connect_sign_ins_v1")).length
			await Effect.runPromise(vaultZero.actor.eraseSecret("cred_legacy"))
			expect(openSignIns(vaultDb)).toBe(1)
			await Effect.runPromise(vaultZero.actor.seal())
			expect(openSignIns(vaultDb)).toBe(0)
			expect(openSignIns(otherVaultDb)).toBe(1)

			// A sealed vault starts no sign-in either.
			const other = await bootConnection(
				"vlt_other",
				{ [VAULT_ENCRYPTION_KEYS_ENV]: "live-key-1" },
				otherVaultDb,
			)
			const later = { ...signIn, id: "later", expires_at: Date.now() + 60_000 }
			expect(await Effect.runPromise(other.actor.beginConnectSignIn(later))).toBe(true)
			await Effect.runPromise(other.actor.seal())
			expect(await Effect.runPromise(other.actor.beginConnectSignIn(later))).toBe(false)
			expect(openSignIns(otherVaultDb)).toBe(0)

			makeProviderCredentials(provDb.sql, fetch, () => 1000, {
				cipher: plaintextCustodyCipher,
				scope: PROVIDER_CREDENTIAL_REGISTRY,
			}).create(provId, "typesafe", "Legacy Decision", {}, Redacted.make("ts-plain"), null)
			const provZero = await bootConnection(PROVIDER_CREDENTIAL_REGISTRY, {}, provDb)
			expect(canSealCustody(provZero.cipher)).toBe(false)
			expect(
				(await Effect.runPromise(provZero.actor.listProviderCredentials(null, 10))).data.map(
					(r) => r.id,
				),
			).toEqual([provId])
			expect((await Effect.runPromise(provZero.actor.getProviderCredential(provId)))?.id).toBe(
				provId,
			)

			// 2) Configured CustodyCipherLive reports canSealCustody === true and dispatchJudgment enforces 512 KiB bound.
			const provLive = await bootConnection(
				PROVIDER_CREDENTIAL_REGISTRY,
				{ [VAULT_ENCRYPTION_KEYS_ENV]: "live-key-1" },
				provDb,
			)
			expect(canSealCustody(provLive.cipher)).toBe(true)

			let chunksPushed = 0
			let canceled = false
			networkImpl = async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							chunksPushed += 1
							if (chunksPushed > 100) {
								controller.close()
								return
							}
							controller.enqueue(new Uint8Array(64 * 1024).fill(0x61))
						},
						cancel() {
							canceled = true
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				)
			const oversized = await Effect.runPromise(
				provLive.actor.dispatchJudgment(
					provId,
					JSON.stringify({ model: "jev", state: "hi", questions: {} }),
				),
			)
			// The provider bills this answer. A 502 would have the question asked, and billed, again.
			expect(oversized).toEqual({ status: 200, text: "" })
			expect(canceled).toBe(true)
			expect(chunksPushed).toBeLessThan(20)

			networkImpl = async () =>
				new Response('{"answers":{},"usage":{"input_tokens":1}}', { status: 200 })
			const ok = await Effect.runPromise(
				provLive.actor.dispatchJudgment(
					provId,
					JSON.stringify({ model: "jev", state: "hi", questions: {} }),
				),
			)
			expect(ok).toEqual({ status: 200, text: '{"answers":{},"usage":{"input_tokens":1}}' })
		} finally {
			vaultDb.close()
			otherVaultDb.close()
			provDb.close()
		}
	})
})
