import { afterEach, describe, expect, it } from "vitest"
import type { CredentialResolution } from "../src/Connection/CredentialResolver.ts"
import { makeCustodyDatabase } from "./helpers/CustodyDatabase.ts"
import {
	initialTokens,
	openOAuthCustodyFixture,
	profile,
	rotation,
	target,
} from "./helpers/OAuthCustodyFixture.ts"

const credential = "cred_fixture"
const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []
afterEach(() => {
	for (const db of databases.splice(0)) {
		db.close()
	}
})
const renewed = {
	...initialTokens,
	access_token: "fixture-access-renewed",
	refresh_token: "fixture-refresh-renewed",
}

const fixture = (
	reply: (request: Request) => Promise<Response> = async () => Response.json(rotation),
	now?: () => number,
) => {
	const db = makeCustodyDatabase()
	databases.push(db)
	const sent: Array<Request> = []
	const dispatched = Promise.withResolvers<void>()
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		expect(request.url).toBe(profile.token_endpoint)
		expect(request.redirect).toBe("manual")
		const body = new URLSearchParams(await request.clone().text())
		expect(body.get("grant_type")).toBe("refresh_token")
		expect(body.get("resource")).toBe(target)
		expect(body.get("client_id")).toBe(profile.client_id)
		sent.push(request)
		dispatched.resolve()
		return reply(request)
	}
	const reopen = (live?: () => Promise<boolean>) =>
		openOAuthCustodyFixture(db.sql, {
			fetch,
			...(live === undefined ? {} : { live }),
			...(now === undefined ? {} : { now }),
		})
	const owner = reopen()
	expect(owner.authorize(credential)).toBe(true)
	return { db, owner, reopen, sent, dispatched: dispatched.promise }
}
const token = (value: CredentialResolution) => {
	if ("refused" in value) {
		throw new Error(value.refused)
	}
	return value.held.token
}

describe("production OAuth custody recovery", { tags: ["acceptance"] }, () => {
	it("shares a rotating refresh and reopens the committed pair without exposing tokens in status", async () => {
		const waiting = Promise.withResolvers<Response>()
		const f = fixture(() => waiting.promise)
		expect(
			await f.owner.credentials.resolve(credential, "https://other.example.test/mcp"),
		).toHaveProperty("refused")
		const first = f.owner.credentials.resolve(credential, target)
		const second = f.owner.credentials.resolve(credential, target)
		await f.dispatched
		expect(f.owner.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "refreshing" } },
		})
		waiting.resolve(Response.json(rotation))
		expect((await Promise.all([first, second])).map(token)).toEqual([
			rotation.access_token,
			rotation.access_token,
		])
		expect(f.sent).toHaveLength(1)
		expect(token(await f.reopen().credentials.resolve(credential, target))).toBe(
			rotation.access_token,
		)
		expect(f.owner.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { access_token: rotation.access_token, refresh_token: rotation.refresh_token },
		})
		for (const secret of [
			initialTokens.access_token,
			initialTokens.refresh_token,
			rotation.access_token,
			rotation.refresh_token,
		]) {
			expect(JSON.stringify(f.reopen().credentials.status(credential))).not.toContain(secret)
		}
	})

	it("does not send a refresh token if recording the durable intent fails", async () => {
		const f = fixture()
		f.db.failAt("INSERT INTO oauth_grants")
		expect(await f.owner.credentials.resolve(credential, target)).toHaveProperty("refused")
		expect(f.sent).toHaveLength(0)
		expect(f.owner.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "ready" }, refresh_token: initialTokens.refresh_token },
		})
		expect(token(await f.reopen().credentials.resolve(credential, target))).toBe(
			rotation.access_token,
		)
		expect(f.sent).toHaveLength(1)
	})

	it("keeps an expired grant retryable when the authority check fails before dispatch", async () => {
		const f = fixture()
		const authority = Promise.withResolvers<boolean>()
		const checking = Promise.withResolvers<void>()
		let checks = 0
		const { credentials, grants } = f.reopen(async () => {
			checks++
			if (checks === 1) {
				checking.resolve()
				return authority.promise
			}
			return true
		})
		const first = credentials.resolve(credential, target)
		await checking.promise
		const second = credentials.resolve(credential, target)
		authority.reject(new Error("The authority service is temporarily unavailable."))
		const retry = {
			refused: "The connection could not be refreshed. Try again.",
			kind: "authentication",
		}
		expect(await Promise.all([first, second])).toEqual([retry, retry])
		expect(f.sent).toHaveLength(0)
		expect(grants.read(credential)).toMatchObject({
			type: "held",
			grant: { ...initialTokens, lifecycle: { phase: "ready" } },
		})
		expect(token(await credentials.resolve(credential, target))).toBe(rotation.access_token)
		expect(f.sent).toHaveLength(1)
	})

	it("clears the grant without sending a refresh if the authority check denies access", async () => {
		const f = fixture()
		const { credentials, grants } = f.reopen(async () => false)
		expect(await credentials.resolve(credential, target)).toHaveProperty("refused")
		expect(grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, access_token: null, refresh_token: null },
		})
		expect(f.sent).toHaveLength(0)
	})

	it("retries a recorded intent once after another owner recovers it, and fences the interrupted owner", async () => {
		const f = fixture()
		const checking = Promise.withResolvers<void>()
		const release = Promise.withResolvers<boolean>()
		const interrupted = f
			.reopen(() => {
				checking.resolve()
				return release.promise
			})
			.credentials.resolve(credential, target)
		await checking.promise
		expect(token(await f.reopen().credentials.resolve(credential, target))).toBe(
			rotation.access_token,
		)
		release.resolve(true)
		expect(await interrupted).toHaveProperty("refused")
		expect(f.sent).toHaveLength(1)
	})

	it("requires a new authorization after a failed commit without replaying a rotating token", async () => {
		const f = fixture(async () => {
			f.db.failCommit()
			return Response.json(rotation)
		})
		expect(await f.owner.credentials.resolve(credential, target)).toHaveProperty("refused")
		expect(await f.reopen().credentials.resolve(credential, target)).toHaveProperty("refused")
		expect(await f.reopen().credentials.resolve(credential, target)).toHaveProperty("refused")
		expect(f.owner.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, access_token: null, refresh_token: null },
		})
		expect(f.sent).toHaveLength(1)
	})

	it.each(["timed-out reply", "server error"] as const)(
		"keeps the grant after a %s so a request after the wait refreshes again",
		async (failure) => {
			let now = 2000
			const f = fixture(
				async () => {
					if (failure === "timed-out reply") {
						throw new DOMException("The rotating reply was lost", "TimeoutError")
					}
					return new Response("unavailable", { status: 503 })
				},
				() => now,
			)
			expect(await f.owner.credentials.resolve(credential, target)).toEqual({
				refused: "The connection could not be refreshed. Try again.",
				kind: "authentication",
			})
			expect(f.owner.grants.read(credential)).toMatchObject({
				type: "held",
				grant: {
					lifecycle: { phase: "ready" },
					access_token: initialTokens.access_token,
					refresh_token: initialTokens.refresh_token,
				},
			})
			expect(await f.reopen().credentials.resolve(credential, target)).toHaveProperty("refused")
			expect(f.sent).toHaveLength(1)
			now += 5000
			expect(await f.reopen().credentials.resolve(credential, target)).toHaveProperty("refused")
			expect(f.sent).toHaveLength(2)
		},
	)

	it("clears a grant on definitive provider revocation", async () => {
		const f = fixture(async () => Response.json({ error: "invalid_grant" }, { status: 400 }))
		expect(await f.owner.credentials.resolve(credential, target)).toHaveProperty("refused")
		expect(await f.reopen().credentials.resolve(credential, target)).toHaveProperty("refused")
		expect(f.owner.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, access_token: null, refresh_token: null },
		})
		expect(f.sent).toHaveLength(1)
	})

	it.each(["credential", "vault", "new authorization"] as const)(
		"refuses a late refresh after changing the %s",
		async (ending) => {
			const waiting = Promise.withResolvers<Response>()
			const f = fixture(() => waiting.promise)
			expect(f.owner.authorize("other", { ...initialTokens, expires_at: null })).toBe(true)
			const pending = f.owner.credentials.resolve(credential, target)
			await f.dispatched
			const replacement = f.reopen()
			if (ending === "credential") {
				replacement.custody.erase(credential)
			} else if (ending === "vault") {
				replacement.custody.seal()
			} else {
				expect(replacement.authorize(credential, { ...renewed, expires_at: null })).toBe(true)
			}
			waiting.resolve(Response.json(rotation))
			expect(await pending).toHaveProperty("refused")
			const next = await f.reopen().credentials.resolve(credential, target)
			if (ending === "new authorization") {
				expect(token(next)).toBe(renewed.access_token)
			} else {
				expect(next).toHaveProperty("refused")
				expect(replacement.authorize(credential)).toBe(false)
			}
			const stored = JSON.stringify(Array.from(f.db.sql.exec("SELECT * FROM oauth_grants")))
			expect(stored).not.toContain(rotation.access_token)
			expect(stored).not.toContain(rotation.refresh_token)
			const other = await f.reopen().credentials.resolve("other", target)
			if (ending === "vault") {
				expect(other).toHaveProperty("refused")
			} else {
				expect(token(other)).toBe(initialTokens.access_token)
			}
			expect(f.sent).toHaveLength(1)
		},
	)

	it("refreshes a newly authorized generation while a superseded reply is still pending", async () => {
		const waiting = Promise.withResolvers<Response>()
		const f = fixture(async (request) =>
			new URLSearchParams(await request.text()).get("refresh_token") === renewed.refresh_token
				? Response.json(rotation)
				: waiting.promise,
		)
		const old = f.owner.credentials.resolve(credential, target)
		await f.dispatched
		expect(f.owner.authorize(credential, renewed)).toBe(true)
		expect(token(await f.owner.credentials.resolve(credential, target))).toBe(rotation.access_token)
		waiting.resolve(Response.json({ error: "invalid_grant" }, { status: 400 }))
		expect(await old).toHaveProperty("refused")
		expect(f.owner.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { access_token: rotation.access_token, refresh_token: rotation.refresh_token },
		})
		expect(f.sent).toHaveLength(2)
	})
})
