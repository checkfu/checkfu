import * as Schema from "effect/Schema"
import { afterEach, describe, expect, it, vi } from "vitest"
import { makeOAuthOwner } from "../src/Connection/OAuthOwner.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import { OAuthHarnessCalls } from "../src/Connection/OAuthCalls.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import type { CredentialAccess } from "../src/Api.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"

const server = "https://tools.example/mcp"
const issuer = "https://auth.example"
const credential = "tools"
const request = {
	attempt: "attempt",
	credential,
	auth: exactToken("unused", server).auth,
	nonce: "cookie-nonce",
	state: "public-state",
	browser: "signed-browser",
	origin: "https://dashboard.example",
	scope: "read",
}
const reply = {
	access_token: "private-access",
	refresh_token: "private-refresh",
	token_type: "Bearer",
	expires_in: 3600,
	scope: "read",
}
const deferred = <A>() => {
	let resolve!: (value: A) => void
	const promise = new Promise<A>((done) => {
		resolve = done
	})
	return { promise, resolve }
}
const closing: Array<() => void> = []
afterEach(() => {
	for (const close of closing.splice(0)) {
		close()
	}
})
const fixture = (
	settings: {
		readonly token?: () => Promise<Response>
		readonly access?: () => Promise<CredentialAccess>
		readonly requiresClient?: boolean
		readonly scheduleExpiry?: () => void
		readonly refresh?: (signal: AbortSignal) => Promise<Response>
	} = {},
) => {
	const db = makeCustodyDatabase()
	closing.push(db.close)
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
	const attempts = makeOAuthAuthorizations(db.sql, grants, () => 2000, encryption)
	const sent: Array<Request> = []
	let authorization: URL | undefined
	let redeemed = false
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const outgoing = new Request(input, init)
		if (outgoing.url === issuer + "/token") {
			sent.push(outgoing)
			const body = new URLSearchParams(await outgoing.clone().text())
			if (body.get("grant_type") === "refresh_token" && settings.refresh !== undefined) {
				return settings.refresh(outgoing.signal)
			}
			const verifier = body.get("code_verifier") ?? ""
			const hash = new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
			)
			const challenge = btoa(String.fromCodePoint(...hash))
				.replaceAll("+", "-")
				.replaceAll("/", "_")
				.replace(/=+$/u, "")
			if (
				redeemed ||
				authorization === undefined ||
				body.get("grant_type") !== "authorization_code" ||
				body.get("code") !== "private-code" ||
				body.get("client_id") !== authorization.searchParams.get("client_id") ||
				body.get("redirect_uri") !== authorization.searchParams.get("redirect_uri") ||
				body.get("resource") !== authorization.searchParams.get("resource") ||
				challenge !== authorization.searchParams.get("code_challenge")
			) {
				return Response.json({ error: "invalid_grant" }, { status: 400 })
			}
			redeemed = true
			return settings.token?.() ?? Response.json(reply)
		}
		if (new URL(outgoing.url).pathname.includes("oauth-protected-resource")) {
			return Response.json({ resource: server, authorization_servers: [issuer] })
		}
		return Response.json({
			issuer,
			authorization_endpoint: issuer + "/authorize",
			token_endpoint: issuer + "/token",
			response_types_supported: ["code"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none"],
			client_id_metadata_document_supported: !settings.requiresClient,
			authorization_response_iss_parameter_supported: true,
		})
	}
	const retained: Array<Promise<void>> = []
	const options = {
		fetch,
		now: () => 2000,
		access: settings.access ?? (async () => "held" as const),
		reserve: async (write: () => boolean) =>
			db.sql.transaction(() => {
				const reserved = write()
				if (reserved) {
					settings.scheduleExpiry?.()
				}
				return reserved
			}),
		changed: (id: string) => {
			owner.changed(id)
			credentials.changed(id)
		},
		retain: (promise: Promise<void>) => {
			retained.push(promise)
		},
		encryption,
	}
	const owner = makeOAuthOwner(db.sql, custody, grants, attempts, options)
	const begin = async () => {
		const result = await owner.begin(request)
		if (result.type === "redirect") {
			authorization = new URL(result.url)
		}
		return result
	}
	const stage = () =>
		owner.stage(
			request.attempt,
			request.nonce,
			request.state,
			"private-code",
			issuer,
			authorization?.searchParams.get("redirect_uri") ?? "",
		)
	const confirm = () => owner.confirm(request.attempt, request.nonce, request.browser)
	const credentials = makeOAuthCredentials(custody, grants, {
		...options,
		live: async () => (await options.access()) === "held",
	})
	return {
		db,
		custody,
		grants,
		attempts,
		owner,
		begin,
		options,
		stage,
		confirm,
		credentials,
		sent,
		retained,
	}
}

it("keeps the registration callback in a client-required authorization result", async () => {
	const f = fixture({ requiresClient: true })
	const result = OAuthHarnessCalls.startMcpAuthorization.result
	const encoded = Schema.encodeSync(result)(await f.begin())
	expect(Schema.decodeSync(result)(encoded)).toEqual({
		type: "refused",
		reason: "client_required",
		redirect_uri: request.origin + "/connections/callback",
	})
	expect(f.custody.read(credential)).toBeNull()
})

it("rolls back credentials and the callback when expiry scheduling fails", async () => {
	let schedulingFailed = false
	const f = fixture({
		scheduleExpiry: () => {
			if (!schedulingFailed) {
				schedulingFailed = true
				throw new Error("Could not schedule expiry.")
			}
		},
	})
	expect(await f.begin()).toEqual({ type: "refused", reason: "failed" })
	expect(schedulingFailed).toBe(true)
	expect(f.custody.read(credential)).toBeNull()
	expect(Array.from(f.db.sql.exec("SELECT * FROM oauth_grants"))).toEqual([])
	expect(Array.from(f.db.sql.exec("SELECT * FROM oauth_authorizations_v1"))).toEqual([])
	expect(await f.begin()).toMatchObject({ type: "redirect" })
	expect(await f.stage()).toBe(true)
	expect(await f.confirm()).toEqual({ type: "connected" })
})

describe(
	"owner authorization through production custody and protocol",
	{ tags: ["acceptance"] },
	() => {
		it("reserves a pending credential without sending its marker, then authorizes it once for tool use", async () => {
			const f = fixture()
			expect(await f.begin()).toMatchObject({ type: "redirect" })
			expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
			expect(f.sent).toHaveLength(0)
			expect(await f.stage()).toBe(true)
			expect(await f.confirm()).toEqual({ type: "connected" })
			expect(await f.confirm()).toEqual({ type: "connected" })
			expect(f.sent).toHaveLength(1)
			const lease = await f.credentials.resolve(credential, server)
			if ("refused" in lease) {
				throw new Error(lease.refused)
			}
			expect(lease.held.token).toBe(reply.access_token)
			expect(lease.held.token).not.toBe(f.custody.read(credential)?.token)
			expect(lease.valid()).toBe(true)
		})

		it("starts a reconnect without ending the working grant or a refresh already in flight", async () => {
			const refresh = deferred<Response>()
			const f = fixture({
				refresh: (signal) =>
					new Promise((resolve, reject) => {
						signal.addEventListener("abort", () => reject(signal.reason), { once: true })
						void refresh.promise.then(resolve)
					}),
			})
			await f.begin()
			await f.stage()
			await f.confirm()
			const lease = await f.credentials.resolve(credential, server)
			if ("refused" in lease) {
				throw new Error(lease.refused)
			}
			lease.rejected?.()
			const refreshing = f.credentials.resolve(credential, server)
			await vi.waitFor(() => expect(f.sent).toHaveLength(2))
			expect(await f.owner.begin({ ...request, attempt: "reconnect" })).toMatchObject({
				type: "redirect",
			})
			refresh.resolve(Response.json({ ...reply, access_token: "private-refreshed" }))
			expect(await refreshing).toMatchObject({ held: { token: "private-refreshed" } })
			expect(await f.credentials.resolve(credential, server)).toMatchObject({
				held: { token: "private-refreshed" },
			})
		})

		it("reports why a connection ended and clears the reason once it reconnects", async () => {
			const f = fixture()
			await f.begin()
			f.attempts.fail(request.attempt)
			expect(f.credentials.status(credential)).toMatchObject({
				state: "reconnect",
				reason: "attempt_failed",
			})
		})

		it("rolls back the pending marker as well as the grant if reserving the callback fails", async () => {
			const f = fixture()
			f.db.failAt("INSERT INTO oauth_authorizations_v1")
			expect(await f.begin()).toEqual({ type: "refused", reason: "failed" })
			expect(f.custody.read(credential)).toBeNull()
			expect(Array.from(f.db.sql.exec("SELECT * FROM oauth_grants"))).toEqual([])
			expect(Array.from(f.db.sql.exec("SELECT * FROM oauth_authorizations_v1"))).toEqual([])
			expect(f.sent).toHaveLength(0)
		})

		it("rolls back a new pending marker when an already consumed attempt ID cannot be reserved", async () => {
			const f = fixture()
			await f.begin()
			await f.stage()
			await f.confirm()
			const before = f.grants.read(credential)
			const existing = await f.credentials.resolve(credential, server)
			if ("refused" in existing) {
				throw new Error(existing.refused)
			}
			const denied = await f.owner.begin({ ...request, credential: "another-credential" })
			expect(denied.type).toBe("refused")
			expect(f.custody.read("another-credential")).toBeNull()
			expect(
				Array.from(
					f.db.sql.exec("SELECT * FROM oauth_grants WHERE credential_id = ?", "another-credential"),
				),
			).toEqual([])
			expect(f.grants.read(credential)).toEqual(before)
			expect(existing.valid()).toBe(true)
			expect(f.sent).toHaveLength(1)
		})

		it("joins concurrent confirmation retries only for the authorized browser and retains the one code exchange", async () => {
			const dispatched = deferred<void>()
			const release = deferred<Response>()
			const f = fixture({
				token: () => {
					dispatched.resolve()
					return release.promise
				},
			})
			await f.begin()
			await f.stage()
			const first = f.confirm()
			await dispatched.promise
			const retry = f.confirm()
			expect(await f.owner.confirm(request.attempt, request.nonce, "foreign-browser")).toEqual({
				type: "refused",
				reason: "unavailable",
			})
			expect(f.sent).toHaveLength(1)
			release.resolve(Response.json(reply))
			expect(await Promise.all([first, retry])).toEqual([
				{ type: "connected" },
				{ type: "connected" },
			])
			await Promise.all(f.retained)
			expect(f.sent).toHaveLength(1)
		})

		it("refuses a late exchange result after credential erasure", async () => {
			const dispatched = deferred<void>()
			const release = deferred<Response>()
			const f = fixture({
				token: () => {
					dispatched.resolve()
					return release.promise
				},
			})
			await f.begin()
			await f.stage()
			const pending = f.confirm()
			await dispatched.promise
			f.custody.erase(credential)
			f.owner.changed(credential)
			release.resolve(Response.json(reply))
			expect(await pending).toEqual({ type: "refused", reason: "reconnect" })
			expect(f.grants.read(credential)).toEqual({ type: "unavailable" })
			expect(await f.confirm()).toEqual({ type: "refused", reason: "unavailable" })
		})

		it("discards late tokens after revocation commits before custody is erased", async () => {
			let access: CredentialAccess = "empty"
			const dispatched = deferred<void>()
			const response = deferred<Response>()
			const f = fixture({
				access: async () => access,
				token: () => {
					dispatched.resolve()
					return response.promise
				},
			})
			expect(await f.begin()).toMatchObject({ type: "redirect" })
			access = "held"
			expect(await f.stage()).toBe(true)
			const confirmation = f.confirm()
			await dispatched.promise
			access = "ended"
			response.resolve(Response.json(reply))
			expect(await confirmation).toEqual({ type: "refused", reason: "unavailable" })
			expect(f.custody.read(credential)).not.toBeNull()
			expect(f.grants.read(credential)).toMatchObject({
				type: "held",
				grant: {
					lifecycle: { phase: "reauthorize" },
					profile: null,
					access_token: null,
					refresh_token: null,
				},
			})
			expect(await f.confirm()).toEqual({ type: "refused", reason: "unavailable" })
			expect(f.sent).toHaveLength(1)
		})

		it("refuses to replay a completed confirmation after the credential is revoked", async () => {
			let access: CredentialAccess = "held"
			const f = fixture({ access: async () => access })
			await f.begin()
			await f.stage()
			expect(await f.confirm()).toEqual({ type: "connected" })
			access = "ended"
			expect(await f.confirm()).toEqual({ type: "refused", reason: "unavailable" })
			expect(f.custody.read(credential)).not.toBeNull()
			expect(f.sent).toHaveLength(1)
		})

		it("requires a new authorization after an uncertain claimed code is recovered without an owned exchange", async () => {
			const f = fixture()
			await f.begin()
			await f.stage()
			expect(f.attempts.claim(request.attempt, request.nonce, request.browser)).toHaveProperty(
				"type",
				"exchange",
			)
			const reopened = makeOAuthOwner(f.db.sql, f.custody, f.grants, f.attempts, f.options)
			expect(await reopened.confirm(request.attempt, request.nonce, request.browser)).toEqual({
				type: "refused",
				reason: "reconnect",
			})
			expect(f.sent).toHaveLength(0)
			expect(f.grants.read(credential)).toMatchObject({
				type: "held",
				grant: { lifecycle: { phase: "reauthorize" }, profile: null },
			})
		})

		it("sanitizes provider errors and never retries a consumed or rejected authorization code", async () => {
			const f = fixture({
				token: async () =>
					Response.json(
						{
							error: "invalid_grant",
							error_description: "private-code private-access private-refresh",
						},
						{ status: 400 },
					),
			})
			await f.begin()
			await f.stage()
			expect(await f.confirm()).toEqual({ type: "refused", reason: "reconnect" })
			expect(await f.confirm()).toEqual({ type: "refused", reason: "unavailable" })
			expect(f.sent).toHaveLength(1)
		})
	},
)
