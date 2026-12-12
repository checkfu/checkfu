import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"

const server = "https://tools.example/mcp"
const credential = "tools"
const profile = {
	server_url: server,
	resource: server,
	issuer: "https://auth.example",
	authorization_endpoint: "https://auth.example/authorize",
	token_endpoint: "https://auth.example/token",
	client_id: "client",
	client_secret: "private-client-secret",
	client_auth: "client_secret_basic" as const,
}
const prepared = {
	profile,
	scope: "read",
	issParameterSupported: true,
	redirect: "https://dashboard.example/connections/callback",
}
const tokens = {
	access_token: "opaque-private-access",
	refresh_token: "opaque-private-refresh",
	expires_at: 1_000_000_000,
	scope: "read",
}
const options = {
	nonce: "private-cookie-nonce",
	state: "public-random-state",
	browser: "signed-browser-binding",
	redirect: "https://dashboard.example/connections/callback",
	verifier: "private-verifier",
	admitted: () => true,
}
const closing: Array<() => void> = []
afterEach(() => {
	for (const close of closing.splice(0)) {
		close()
	}
})

const fixture = (path?: string) => {
	const db = makeCustodyDatabase(path)
	let closed = false
	const close = () => {
		if (!closed) {
			closed = true
			db.close()
		}
	}
	closing.push(close)
	const encryption = testCustodyEncryption()
	const custody = makeSecretCustody(
		db.sql,
		{
			replaced: (id) => {
				grants.replaced(id)
				attempts.erased(id)
			},
			erased: (id) => {
				grants.erased(id)
				attempts.erased(id)
			},
			sealed: () => {
				grants.sealed()
				attempts.sealed()
			},
		},
		encryption,
	)
	const grants = makeOAuthGrantStore(db.sql, custody, encryption)
	let now = 2000
	const attempts = makeOAuthAuthorizations(db.sql, grants, () => now, encryption)
	custody.put(credential, exactToken("managed-placeholder", server), "create")
	const begin = (id = "attempt") => {
		const epoch = attempts.begin(id, credential, prepared, options)
		if (epoch === null) {
			throw new Error("Fixture authorization was refused")
		}
		return epoch
	}
	const stage = (id = "attempt") =>
		attempts.stage(
			id,
			options.nonce,
			options.state,
			"private-code",
			profile.issuer,
			options.redirect,
		)
	const claim = (id = "attempt") => attempts.claim(id, options.nonce, options.browser)
	const rows = () => Array.from(db.sql.exec("SELECT * FROM oauth_authorizations_v1"))
	return {
		db,
		close,
		custody,
		grants,
		attempts,
		begin,
		stage,
		claim,
		rows,
		advance: (ms: number) => {
			now += ms
		},
	}
}

describe("durable owner authorization claims", { tags: ["acceptance"] }, () => {
	it("requires the matching attempt cookie, state and signed browser before claiming a code exactly once", async () => {
		const f = fixture()
		f.begin()
		expect(
			await f.attempts.stage(
				"attempt",
				"foreign-cookie",
				options.state,
				"code",
				profile.issuer,
				options.redirect,
			),
		).toBe(false)
		expect(
			await f.attempts.stage(
				"attempt",
				options.nonce,
				"foreign-state",
				"code",
				profile.issuer,
				options.redirect,
			),
		).toBe(false)
		expect(
			await f.attempts.stage(
				"attempt",
				options.nonce,
				options.state,
				"code",
				"https://other.example",
				options.redirect,
			),
		).toBe(false)
		expect(await f.stage()).toBe(true)
		expect(await f.stage()).toBe(false)
		expect(f.attempts.claim("attempt", options.nonce, "other-browser")).toEqual({
			type: "unavailable",
		})
		const claim = f.claim()
		expect(claim).toMatchObject({
			type: "exchange",
			request: { code: "private-code", verifier: options.verifier, issuer: profile.issuer },
		})
		expect(f.claim()).toEqual({ type: "claimed" })
		const stored = JSON.stringify(f.rows())
		expect(stored).not.toContain("private-code")
		expect(stored).not.toContain(options.verifier)
	})

	it("keeps a claimed code consumed after closing and reopening the actual SQLite database", async ({
		onTestFinished,
	}) => {
		const directory = await mkdtemp(join(tmpdir(), "oauth-owner-"))
		onTestFinished(() => rm(directory, { recursive: true, force: true }))
		const file = join(directory, "custody.sqlite")
		const f = fixture(file)
		f.begin()
		expect(await f.stage()).toBe(true)
		expect(f.claim()).toHaveProperty("type", "exchange")
		f.close()
		const reopened = fixture(file)
		expect(reopened.claim()).toEqual({ type: "claimed" })
		reopened.attempts.fail("attempt")
		expect(reopened.claim()).toEqual({ type: "unavailable" })
		expect(reopened.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, profile: null },
		})
		expect(JSON.stringify(reopened.rows())).not.toContain("private-code")
		reopened.close()
	})

	it("commits a token pair and its success receipt together, keeping confirmation retries idempotent", async () => {
		const f = fixture()
		const epoch = f.begin()
		expect(await f.stage()).toBe(true)
		f.claim()
		expect(f.attempts.complete("attempt", credential, epoch, tokens)).toBe(true)
		expect(f.claim()).toEqual({ type: "complete", credential })
		expect(
			f.attempts.complete("attempt", credential, epoch, {
				...tokens,
				access_token: "other-access",
			}),
		).toBe(false)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "ready" }, access_token: tokens.access_token },
		})
		f.advance(300_001)
		f.attempts.expire()
		expect(f.rows()).toEqual([])
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "ready" }, access_token: tokens.access_token },
		})
	})

	it("rolls back both the token write and success receipt when the receipt cannot commit", async () => {
		const f = fixture()
		const epoch = f.begin()
		await f.stage()
		f.claim()
		f.db.failAt("INSERT INTO oauth_authorizations_v1")
		expect(() => f.attempts.complete("attempt", credential, epoch, tokens)).toThrow("stopped at")
		expect(f.claim()).toEqual({ type: "claimed" })
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "authorizing" }, access_token: null },
		})
		f.attempts.fail("attempt")
		expect(f.attempts.complete("attempt", credential, epoch, tokens)).toBe(false)
	})

	it("restores the previous working grant if creating its replacement authorization attempt fails", () => {
		const f = fixture()
		const before = f.grants.beginAuthorization(credential, profile)
		if (before === null) {
			throw new Error("Authorization was refused")
		}
		f.grants.commitAuthorization(credential, before, tokens)
		f.db.failAt("INSERT INTO oauth_authorizations_v1")
		expect(() => f.begin()).toThrow("stopped at")
		expect(f.rows()).toEqual([])
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "ready", epoch: before }, access_token: tokens.access_token },
		})
	})

	it.each(["replacement", "credential", "vault"] as const)(
		"clears the attempt on %s and refuses every late code or token result",
		async (kind) => {
			const f = fixture()
			const epoch = f.begin()
			await f.stage()
			f.claim()
			if (kind === "replacement") {
				f.custody.put(credential, exactToken("new-static", server), "replace")
			} else if (kind === "credential") {
				f.custody.erase(credential)
			} else {
				f.custody.seal()
			}
			expect(f.rows()).toEqual([])
			expect(await f.stage()).toBe(false)
			expect(f.claim()).toEqual({ type: "unavailable" })
			expect(f.attempts.complete("attempt", credential, epoch, tokens)).toBe(false)
		},
	)

	it("expires unconfirmed codes and client secrets without accepting a late token pair", async () => {
		const f = fixture()
		const epoch = f.begin()
		await f.stage()
		f.advance(300_001)
		expect(f.claim()).toEqual({ type: "unavailable" })
		f.attempts.expire()
		expect(f.rows()).toEqual([])
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, profile: null },
		})
		expect(f.attempts.complete("attempt", credential, epoch, tokens)).toBe(false)
	})

	it("fences a superseded authorization while its newer replacement is also awaiting a code exchange", async () => {
		const f = fixture()
		const old = f.begin("first")
		await f.stage("first")
		f.claim("first")
		const next = f.begin("second")
		await f.stage("second")
		f.claim("second")
		expect(f.attempts.complete("first", credential, old, tokens)).toBe(false)
		expect(f.attempts.complete("second", credential, next, tokens)).toBe(true)
	})

	describe("reconnecting a working connection", () => {
		const connected = () => {
			const f = fixture()
			const epoch = f.grants.beginAuthorization(credential, profile)
			if (epoch === null || !f.grants.commitAuthorization(credential, epoch, tokens)) {
				throw new Error("Fixture authorization failed")
			}
			const sent: Array<Request> = []
			const credentials = makeOAuthCredentials(f.custody, f.grants, {
				fetch: async (input, init) => {
					sent.push(new Request(input, init))
					return Response.json({ access_token: "refreshed", token_type: "Bearer" })
				},
				now: () => 2000,
				live: async () => true,
				retain: () => {},
			})
			const token = async () => {
				const lease = await credentials.resolve(credential, server)
				return "refused" in lease ? lease.refused : lease.held.token
			}
			return { ...f, epoch, credentials, token, sent }
		}
		const replacement = { ...tokens, access_token: "opaque-reconnected-access" }

		it.each(["abandoned", "expired", "denied"] as const)(
			"keeps the working grant when a reconnect is %s",
			async (ending) => {
				const f = connected()
				const authorization = f.credentials.authorization(credential)
				f.begin()
				expect(await f.token()).toBe(tokens.access_token)
				if (ending === "abandoned") {
					f.attempts.fail("attempt")
				} else if (ending === "expired") {
					f.advance(300_001)
					f.attempts.expire()
				} else {
					expect(
						await f.attempts.deny(
							"attempt",
							options.nonce,
							options.state,
							profile.issuer,
							options.redirect,
						),
					).toBe(true)
				}
				expect(await f.token()).toBe(tokens.access_token)
				expect(f.grants.read(credential)).toMatchObject({
					grant: { lifecycle: { phase: "ready", epoch: f.epoch } },
				})
				expect(f.credentials.authorization(credential)).toBe(authorization)
				expect(f.sent).toEqual([])
			},
		)

		it("swaps tokens, profile and approval identity only when the reconnect completes", async () => {
			const f = connected()
			const authorization = f.credentials.authorization(credential)
			const epoch = f.begin()
			await f.stage()
			expect(f.claim()).toMatchObject({ type: "exchange", prepared: { profile } })
			expect(await f.token()).toBe(tokens.access_token)
			expect(f.credentials.authorization(credential)).toBe(authorization)
			expect(f.attempts.complete("attempt", credential, epoch, replacement)).toBe(true)
			expect(await f.token()).toBe(replacement.access_token)
			expect(f.grants.read(credential)).toMatchObject({
				grant: { lifecycle: { phase: "ready", epoch: f.epoch + 1 } },
			})
			expect(f.credentials.authorization(credential)).not.toBe(authorization)
			expect(f.attempts.complete("attempt", credential, epoch, tokens)).toBe(false)
		})

		it("fences a refresh in flight when the reconnect completes", async () => {
			const f = connected()
			const epoch = f.begin()
			await f.stage()
			f.claim()
			const refreshing = f.grants.beginRefresh(credential, f.epoch, 2000)
			if (refreshing === null) {
				throw new Error("Expected a refresh")
			}
			expect(f.attempts.complete("attempt", credential, epoch, replacement)).toBe(true)
			expect(
				f.grants.commitRefresh(credential, refreshing.lifecycle.epoch, {
					...tokens,
					access_token: "opaque-late-refresh",
				}),
			).toBe(false)
			expect(
				f.grants.lose(credential, refreshing.lifecycle.epoch, { reason: "invalid_grant", at: 0 }),
			).toBe(false)
			expect(await f.token()).toBe(replacement.access_token)
		})

		it("completes a reconnect for a grant that ended while the person was signing in", async () => {
			const f = connected()
			const epoch = f.begin()
			await f.stage()
			f.claim()
			expect(f.grants.lose(credential, f.epoch, { reason: "invalid_grant", at: 0 })).toBe(true)
			expect(f.attempts.complete("attempt", credential, epoch, replacement)).toBe(true)
			expect(await f.token()).toBe(replacement.access_token)
			expect(f.credentials.status(credential)).not.toHaveProperty("reason")
		})

		it("lets only the newest reconnect complete", async () => {
			const f = connected()
			const first = f.begin("first")
			await f.stage("first")
			f.claim("first")
			const second = f.begin("second")
			await f.stage("second")
			f.claim("second")
			expect(f.attempts.complete("first", credential, first, replacement)).toBe(false)
			expect(await f.token()).toBe(tokens.access_token)
			expect(f.attempts.complete("second", credential, second, replacement)).toBe(true)
			expect(await f.token()).toBe(replacement.access_token)
		})

		it.each(["replacement", "credential"] as const)(
			"refuses a staged reconnect after a %s",
			async (kind) => {
				const f = connected()
				const epoch = f.begin()
				await f.stage()
				f.claim()
				if (kind === "replacement") {
					f.custody.put(credential, exactToken("new-static", server), "replace")
				} else {
					f.custody.erase(credential)
				}
				expect(f.attempts.complete("attempt", credential, epoch, replacement)).toBe(false)
			},
		)
	})
})
