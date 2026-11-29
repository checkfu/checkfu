import { afterEach, describe, expect, it } from "vitest"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import type { OAuthProfile, OAuthTokenPair } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { exactToken, makeCustodyDatabase } from "./helpers/CustodyDatabase.ts"

const credential = "credential-a"
const profile: OAuthProfile = {
	server_url: "https://docs.example/mcp",
	issuer: "https://auth.example",
	resource: "https://docs.example/mcp",
	authorization_endpoint: "https://auth.example/authorize",
	token_endpoint: "https://auth.example/token",
	client_id: "public-client",
	client_secret: "private-client-secret",
	client_auth: "client_secret_basic",
}
const tokens: OAuthTokenPair = {
	access_token: "private-access-one",
	refresh_token: "private-refresh-one",
	expires_at: 1_000_000,
	scope: "tools:read",
}
const rotated: OAuthTokenPair = {
	...tokens,
	access_token: "private-access-two",
	refresh_token: "private-refresh-two",
}

const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []
afterEach(() => {
	for (const db of databases.splice(0)) {
		db.close()
	}
})

const fixture = (legacy = false) => {
	const db = makeCustodyDatabase()
	databases.push(db)
	if (legacy) {
		db.sql.exec(
			"CREATE TABLE secrets (credential_id TEXT PRIMARY KEY, secret TEXT NOT NULL, target TEXT NOT NULL)",
		)
	}
	const custody = makeSecretCustody(db.sql, {
		replaced: (id) => grants.replaced(id),
		erased: (id) => grants.erased(id),
		sealed: () => grants.sealed(),
	})
	const grants = makeOAuthGrantStore(db.sql, custody)
	custody.put(credential, exactToken("managed-placeholder", profile.server_url), "create")
	const authorize = () => {
		const epoch = grants.beginAuthorization(credential, profile)
		if (epoch === null) {
			throw new Error("Authorization was refused")
		}
		expect(grants.commitAuthorization(credential, epoch, tokens)).toBe(true)
		return epoch
	}
	const stored = () =>
		JSON.stringify(Array.from(db.sql.exec("SELECT * FROM oauth_grants ORDER BY credential_id")))
	return { db, custody, grants, authorize, stored }
}

describe("private OAuth grant storage", { tags: ["acceptance", "oauth-grant-storage"] }, () => {
	it("refuses an old refresh reply while a newer authorized grant is itself refreshing", () => {
		const { grants, authorize } = fixture()
		const first = grants.beginRefresh(credential, authorize())
		const authorized = grants.beginAuthorization(credential, profile)
		if (first === null || authorized === null) {
			throw new Error("Authorization was refused")
		}
		expect(grants.commitAuthorization(credential, authorized, rotated)).toBe(true)
		const second = grants.beginRefresh(credential, authorized)
		if (second === null) {
			throw new Error("Refresh was refused")
		}
		expect(grants.commitRefresh(credential, first.lifecycle.epoch, tokens)).toBe(false)
		expect(grants.read(credential)).toMatchObject({
			type: "held",
			grant: {
				lifecycle: { phase: "refreshing", epoch: second.lifecycle.epoch },
				access_token: rotated.access_token,
				refresh_token: rotated.refresh_token,
			},
		})
		expect(grants.commitRefresh(credential, second.lifecycle.epoch, rotated)).toBe(true)
	})

	it("does not let token response extensions replace the admitted authorization server", () => {
		const { grants } = fixture()
		const epoch = grants.beginAuthorization(credential, profile)
		if (epoch === null) {
			throw new Error("Authorization was refused")
		}
		const extended = {
			...tokens,
			profile: { ...profile, token_endpoint: "https://other.example/token" },
		}
		expect(grants.commitAuthorization(credential, epoch, extended)).toBe(true)
		expect(grants.read(credential)).toMatchObject({ type: "held", grant: { profile } })
	})

	it("keeps a stale resolver from starting a refresh against a newly authorized grant", () => {
		const { grants, authorize } = fixture()
		const original = authorize()
		const next = grants.beginAuthorization(credential, profile)
		if (next === null) {
			throw new Error("Reauthorization was refused")
		}
		expect(grants.commitAuthorization(credential, next, rotated)).toBe(true)
		expect(grants.beginRefresh(credential, original)).toBeNull()
		expect(grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "ready", epoch: next }, refresh_token: rotated.refresh_token },
		})
	})

	it("fences old code exchanges and rotating refresh replies across replacement and reauthorization", () => {
		const { custody, grants, authorize, stored } = fixture()
		const original = authorize()
		const refreshing = grants.beginRefresh(credential, original)
		expect(refreshing?.lifecycle.epoch).toBeGreaterThan(original)
		if (refreshing === null) {
			throw new Error("Refresh was refused")
		}
		custody.put(credential, exactToken("replacement-static-token", profile.server_url), "replace")
		expect(grants.commitRefresh(credential, refreshing.lifecycle.epoch, rotated)).toBe(false)
		expect(stored()).not.toContain(tokens.refresh_token)
		const next = grants.beginAuthorization(credential, profile)
		expect(next).toBeGreaterThan(refreshing.lifecycle.epoch)
		expect(grants.commitAuthorization(credential, original, rotated)).toBe(false)
		if (next === null) {
			throw new Error("Reauthorization was refused")
		}
		expect(grants.commitAuthorization(credential, next, tokens)).toBe(true)
		expect(stored()).not.toContain(rotated.access_token)
	})

	it.each([false, true])(
		"keeps both the old grant and static secret when a replacement transaction fails (retained table: %s)",
		(legacy) => {
			const { db, custody, grants, authorize, stored } = fixture(legacy)
			authorize()
			const before = stored()
			db.failAt("INSERT INTO oauth_grants")
			expect(() =>
				custody.put(credential, exactToken("new-static-token", profile.server_url), "replace"),
			).toThrow("stopped at")
			expect(stored()).toBe(before)
			expect(custody.read(credential)?.token).toBe("managed-placeholder")
			expect(grants.read(credential)).toMatchObject({
				type: "held",
				grant: { lifecycle: { phase: "ready" }, access_token: tokens.access_token },
			})
		},
	)

	it.each(["credential", "vault"] as const)(
		"erases tokens and client secrets with the %s and refuses every late result",
		(kind) => {
			const { custody, grants, authorize, stored } = fixture()
			const original = authorize()
			const refreshing = grants.beginRefresh(credential, original)
			if (refreshing === null) {
				throw new Error("Refresh was refused")
			}
			if (kind === "credential") {
				custody.erase(credential)
			} else {
				custody.seal()
			}
			expect(grants.read(credential)).toEqual({ type: "unavailable" })
			expect(grants.commitRefresh(credential, refreshing.lifecycle.epoch, rotated)).toBe(false)
			expect(grants.commitAuthorization(credential, original, tokens)).toBe(false)
			expect(grants.beginAuthorization(credential, profile)).toBeNull()
			for (const secret of [tokens.access_token, tokens.refresh_token, profile.client_secret]) {
				expect(stored()).not.toContain(secret)
			}
		},
	)

	it("retains a durable refresh intent so eviction cannot silently replay a rotating token", () => {
		const { db, custody, grants, authorize } = fixture()
		const original = authorize()
		const inFlight = grants.beginRefresh(credential, original)
		if (inFlight === null) {
			throw new Error("Refresh was refused")
		}
		const reopened = makeOAuthGrantStore(db.sql, custody)
		expect(reopened.beginRefresh(credential, original)).toBeNull()
		expect(reopened.lose(credential, inFlight.lifecycle.epoch)).toBe(true)
		expect(grants.commitRefresh(credential, inFlight.lifecycle.epoch, rotated)).toBe(false)
		expect(reopened.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, access_token: null, refresh_token: null },
		})
	})

	it("refuses a mismatched server and never resets an unreadable epoch to reuse an old exchange", () => {
		const { db, custody, grants, authorize } = fixture()
		expect(
			grants.beginAuthorization(credential, {
				...profile,
				server_url: "https://other.example/mcp",
			}),
		).toBeNull()
		const original = authorize()
		db.sql.exec("UPDATE oauth_grants SET grant = ?", "unreadable-private-grant")
		expect(grants.beginAuthorization(credential, profile)).toBeNull()
		custody.put(credential, exactToken("new-static-token", profile.server_url), "replace")
		expect(grants.commitAuthorization(credential, original, tokens)).toBe(false)
		expect(grants.beginAuthorization(credential, profile)).toBeNull()
		expect(custody.read(credential)?.token).toBe("new-static-token")
	})
})
