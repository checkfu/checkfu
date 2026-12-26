import { afterEach, describe, expect, it, vi } from "vitest"
import * as Schema from "effect/Schema"
import { APPROVAL_AUTHORIZATION_CHANGED } from "../src/Connection/CredentialResolver.ts"
import {
	makeOAuthCredentials,
	REFRESH_MARGIN_MS,
	REJECTION_REFRESH_INTERVAL_MS,
} from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"
import { startScriptedMcpServer } from "./workerd/ScriptedMcpServer.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeMachineFetch } from "../src/Connection/MachineFetch.ts"
import { makeMcpCaller } from "@checkfu/pi/mcp-client"
import { mcpCallScope, McpListOutcome } from "@checkfu/pi/mcp"
import { CREDENTIAL_HEADER } from "../src/Workspace/MachineCredentials.ts"
import { oauthEndpoint, oauthFetch } from "../src/Connection/OAuthHttp.ts"

const server = "https://tools.example/mcp"
const profile = {
	server_url: server,
	issuer: "https://auth.example",
	resource: server,
	authorization_endpoint: "https://auth.example/authorize",
	token_endpoint: "https://auth.example/token",
	client_id: "test-client",
	client_secret: "private-client-secret",
	client_auth: "client_secret_basic" as const,
}
const credential = "tools"
const original = {
	access_token: "private-old-access",
	refresh_token: "private-old-refresh",
	expires_at: 1000,
	scope: "tools:read tools:write",
}
const reply = {
	access_token: "private-new-access",
	refresh_token: "private-new-refresh",
	token_type: "Bearer",
	expires_in: 3600,
	scope: "tools:read",
}
const deferred = <A>() => {
	let resolve!: (value: A) => void
	const promise = new Promise<A>((done) => {
		resolve = done
	})
	return { promise, resolve }
}
const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []
const closing: Array<() => Promise<void>> = []
afterEach(async () => {
	for (const close of closing.splice(0).reverse()) {
		await close()
	}
	for (const db of databases.splice(0)) {
		db.close()
	}
})

const fixture = (
	options: {
		readonly fetch?: typeof fetch
		readonly live?: () => Promise<boolean>
		readonly expires?: number | null
		readonly now?: () => number
		readonly refresh?: string | null
		readonly notify?: (credentialId: string, epoch: number, reason: string) => Promise<boolean>
		readonly clientSecrets?: () => Promise<ReadonlyArray<string>>
	} = {},
) => {
	const db = makeCustodyDatabase()
	databases.push(db)
	const encryption = testCustodyEncryption()
	const custody = makeSecretCustody(
		db.sql,
		{
			replaced: (id) => grants.replaced(id),
			erased: (id) => grants.erased(id),
			sealed: () => grants.sealed(),
		},
		encryption,
	)
	const grants = makeOAuthGrantStore(db.sql, custody, encryption)
	custody.put(credential, exactToken("managed-placeholder", server), "create")
	const epoch = grants.beginAuthorization(credential, profile)
	if (
		epoch === null ||
		!grants.commitAuthorization(credential, epoch, {
			...original,
			refresh_token: options.refresh === undefined ? original.refresh_token : options.refresh,
			expires_at: options.expires === undefined ? original.expires_at : options.expires,
		})
	) {
		throw new Error("Fixture authorization failed")
	}
	const sent: Array<Request> = []
	const retained: Array<Promise<void>> = []
	const settings = {
		fetch: (async (input, init) => {
			sent.push(new Request(input, init))
			return options.fetch === undefined ? Response.json(reply) : options.fetch(input, init)
		}) as typeof fetch,
		now: options.now ?? (() => 2000),
		live: options.live ?? (async () => true),
		retain: (promise: Promise<void>) => {
			retained.push(promise)
		},
		...(options.notify === undefined ? {} : { notify: options.notify }),
		...(options.clientSecrets === undefined ? {} : { clientSecrets: options.clientSecrets }),
	}
	const credentials = makeOAuthCredentials(custody, grants, settings)
	return { db, custody, grants, credentials, settings, sent, retained, epoch }
}

it(
	"preserves approval identity during OAuth refresh and refuses it after authorization replacement",
	{ tags: ["acceptance"] },
	async () => {
		const f = fixture()
		const upstream = await startScriptedMcpServer()
		closing.push(() => upstream.close())
		const vault = makeVaultMcp(
			f.custody,
			(input, init) => fetch(new Request(upstream.url, new Request(input, init))),
			f.credentials.resolve,
		)
		closing.push(() => vault.drop())
		const originalAuthorization = f.credentials.authorization(credential)
		if (originalAuthorization === null) {
			throw new Error("Expected the original authorization.")
		}
		const echo = { name: "echo", description: "Echo text.", inputSchema: { type: "object" } }
		const call = (id: string, authorization: string) =>
			vault.call(credential, "session", server, echo, { text: id }, id, authorization)
		expect(await call("automatic-refresh", originalAuthorization)).toMatchObject({ ok: true })
		expect(f.sent).toHaveLength(1)
		expect(f.credentials.authorization(credential)).toBe(originalAuthorization)
		expect(upstream.authorizations.at(-1)).toBe(`Bearer ${reply.access_token}`)

		const epoch = f.grants.beginAuthorization(credential, profile)
		if (epoch === null) {
			throw new Error("Expected an explicit reauthorization.")
		}
		expect(
			f.grants.commitAuthorization(credential, epoch, {
				...original,
				access_token: "private-reconnected-access",
				expires_at: 2000 + REFRESH_MARGIN_MS + 1000,
			}),
		).toBe(true)
		const newAuthorization = f.credentials.authorization(credential)
		if (newAuthorization === null) {
			throw new Error("Expected the replacement authorization.")
		}
		expect(newAuthorization).not.toBe(originalAuthorization)

		const before = upstream.methods.length
		const refusal = { ok: false, message: APPROVAL_AUTHORIZATION_CHANGED }
		expect(await call("stale-approval", originalAuthorization)).toMatchObject(refusal)
		expect(upstream.methods).toHaveLength(before)
		expect(f.sent).toHaveLength(1)
		expect(await call("fresh-approval", newAuthorization)).toMatchObject({ ok: true })
		expect(upstream.methods.slice(before).filter((method) => method === "tools/call")).toEqual([
			"tools/call",
		])
		expect(upstream.authorizations.at(-1)).toBe("Bearer private-reconnected-access")

		const writes: Array<string | null> = []
		const api = makeVaultApi(
			f.custody,
			async (input, init) => {
				writes.push(new Request(input, init).headers.get("authorization"))
				return new Response("Created")
			},
			f.credentials.resolve,
		)
		const write = { method: "POST", url: server, headers: [] }
		expect(await api(credential, write, undefined, originalAuthorization)).toMatchObject(refusal)
		expect(writes).toEqual([])
		expect(await api(credential, write, undefined, newAuthorization)).toMatchObject({ ok: true })
		expect(writes).toEqual(["Bearer private-reconnected-access"])
	},
)

it("reconnects a v0.0.2 grant saved after authorization loss", async () => {
	const f = fixture()
	const priorAuthorization = f.credentials.authorization(credential)
	expect(priorAuthorization).not.toBeNull()
	f.db.sql.exec(
		"UPDATE oauth_grants SET grant = ? WHERE credential_id = ?",
		JSON.stringify({
			version: 1,
			lifecycle: { phase: "reauthorize", epoch: f.epoch },
			profile: null,
			access_token: null,
			refresh_token: null,
			expires_at: null,
			scope: "",
		}),
		credential,
	)
	const grants = makeOAuthGrantStore(f.db.sql, f.custody, testCustodyEncryption())
	const credentials = makeOAuthCredentials(f.custody, grants, f.settings)
	expect(credentials.status(credential)).toMatchObject({ state: "reconnect" })
	expect(credentials.authorization(credential)).toBeNull()
	const epoch = grants.beginAuthorization(credential, profile)
	expect(epoch).toBe(f.epoch + 1)
	if (epoch === null) {
		throw new Error("The saved grant could not be reconnected.")
	}
	expect(
		grants.commitAuthorization(credential, epoch, {
			...original,
			access_token: reply.access_token,
			expires_at: 2000 + REFRESH_MARGIN_MS + 1000,
		}),
	).toBe(true)
	expect(credentials.authorization(credential)).toEqual(expect.any(String))
	expect(credentials.authorization(credential)).not.toBe(priorAuthorization)
	expect(await credentials.resolve(credential, server)).toMatchObject({
		held: { token: reply.access_token },
	})
	expect(f.sent).toHaveLength(0)
})

describe("managed OAuth credentials at request dispatch", { tags: ["acceptance"] }, () => {
	it("refreshes an access token shortly before it expires, uses a fresh short-lived one, and not earlier", async () => {
		const due = fixture({ expires: 2000 + REFRESH_MARGIN_MS - 1 })
		expect(await due.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(due.sent).toHaveLength(1)
		const early = fixture({ expires: 2000 + REFRESH_MARGIN_MS + 1 })
		expect(await early.credentials.resolve(credential, server)).toMatchObject({
			held: { token: original.access_token },
		})
		expect(early.sent).toHaveLength(0)
		const shortLived = fixture({
			expires: 2500,
			fetch: async () => Response.json({ ...reply, expires_in: 30 }),
		})
		expect(await shortLived.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(shortLived.sent).toHaveLength(1)
		const halfway = fixture({
			expires: 2500,
			fetch: async () => Response.json({ ...reply, expires_in: 30 }),
		})
		expect(await halfway.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(halfway.grants.read(credential)).toMatchObject({
			grant: { expires_at: 32_000, refresh_at: 17_000 },
		})
		expect(await halfway.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(halfway.sent).toHaveLength(1)
		const unrefreshable = fixture({ expires: 2001, refresh: null })
		expect(await unrefreshable.credentials.resolve(credential, server)).toMatchObject({
			held: { token: original.access_token },
		})
	})

	it("requires reauthorization when a rejected access token has no refresh token", async () => {
		const f = fixture({ expires: null, refresh: null })
		const lease = await f.credentials.resolve(credential, server)
		if ("refused" in lease) {
			throw new Error(lease.refused)
		}
		lease.rejected?.()
		expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
		expect(f.sent).toHaveLength(0)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "reauthorize" }, access_token: null, refresh_token: null },
		})
	})

	it.each([
		"http://auth.example/token",
		"https://localhost/token",
		"https://host.localhost./token",
		"https://host.localdomain./token",
		"https://host.internal./token",
		"https://host.home.arpa/token",
		"https://127.0.0.1/token",
		"https://2130706433/token",
		"https://[::1]/token",
		"https://user:password@auth.example/token",
		"https://auth.example/token#",
	])("refuses an unsafe token endpoint %s before credentials can be sent", (url) => {
		expect(() => oauthEndpoint(url)).toThrow()
	})

	it("uses refreshed tokens and never replays an MCP tool call after rejection or a lost reply", async ({
		task,
	}) => {
		const upstream = await startScriptedMcpServer()
		closing.push(() => upstream.close())
		let refreshes = 0
		const f = fixture({
			fetch: async () =>
				Response.json({
					...reply,
					access_token: ++refreshes === 1 ? reply.access_token : "private-third-access",
					refresh_token: refreshes === 1 ? reply.refresh_token : "private-third-refresh",
				}),
		})
		let rejectCall = false
		let loseReply = false
		let lostReplyBody: string | undefined
		let rejectedCalls = 0
		const vault = makeVaultMcp(
			f.custody,
			async (input, init) => {
				const request = new Request(input, init)
				expect(request.url).toBe(server)
				if (request.method === "POST") {
					const message = (await request.clone().json()) as { method?: string }
					if (rejectCall && message.method === "tools/call") {
						rejectedCalls++
						return new Response(null, { status: 401 })
					}
					if (loseReply && message.method === "tools/call") {
						const response = await fetch(new Request(upstream.url, request))
						lostReplyBody = await response.text()
						throw new TypeError("The reply was lost after dispatch.")
					}
				}
				return fetch(new Request(upstream.url, request))
			},
			f.credentials.resolve,
		)
		closing.push(() => vault.drop())
		expect(await vault.list(credential, "session", server, 100_000, "list")).toMatchObject({
			ok: true,
		})
		const echo = { name: "echo", description: "Echo text.", inputSchema: { type: "object" } }
		expect(
			await vault.call(credential, "session", server, echo, { text: "hello" }, "echo"),
		).toMatchObject({
			ok: true,
			content: [{ type: "text", text: expect.stringContaining("echo:hello:") }],
		})
		const reflected = await vault.call(
			credential,
			"session",
			server,
			{ ...echo, name: "leak" },
			{},
			"leak",
		)
		expect(reflected).toMatchObject({ ok: true })
		expect(JSON.stringify(reflected)).not.toContain(reply.access_token)
		expect(upstream.authorizations.every((value) => value === `Bearer ${reply.access_token}`)).toBe(
			true,
		)
		rejectCall = true
		expect(
			await vault.call(credential, "session", server, echo, { text: "once" }, "reject"),
		).toMatchObject({ ok: false })
		expect(rejectedCalls).toBe(1)
		expect(refreshes).toBe(1)
		rejectCall = false
		expect(
			await vault.call(credential, "session", server, echo, { text: "next" }, "next"),
		).toMatchObject({ ok: true })
		expect(refreshes).toBe(2)
		expect(new URLSearchParams(await f.sent[1]!.text()).get("refresh_token")).toBe(
			reply.refresh_token,
		)
		expect(upstream.authorizations.at(-1)).toBe("Bearer private-third-access")
		const before = upstream.methods.length
		loseReply = true
		expect(
			await vault.call(credential, "session", server, echo, { text: "ambiguous" }, "lost-reply"),
		).toMatchObject({ ok: false })
		expect(lostReplyBody).toContain("echo:ambiguous:")
		expect(upstream.methods.slice(before).filter((method) => method === "tools/call")).toEqual([
			"tools/call",
		])
		expect(refreshes).toBe(2)
	})

	it.each(["expired", "erased"] as const)(
		"checks OAuth again when custody is %s during the authority read",
		async (change) => {
			const checking = deferred<void>()
			const release = deferred<boolean>()
			let now = original.expires_at - 1
			const live = vi
				.fn(async () => true)
				.mockImplementationOnce(() => {
					checking.resolve()
					return release.promise
				})
			const f = fixture({ live, now: () => now })
			const upstream = await startScriptedMcpServer()
			closing.push(() => upstream.close())
			const vault = makeVaultMcp(
				f.custody,
				(input, init) => fetch(new Request(upstream.url, new Request(input, init))),
				f.credentials.resolve,
			)
			closing.push(() => vault.drop())
			const authorization = f.credentials.authorization(credential)
			if (authorization === null) {
				throw new Error("Expected the original authorization.")
			}
			const echo = { name: "echo", description: "Echo text.", inputSchema: { type: "object" } }
			const call = vault.call(
				credential,
				"session",
				server,
				echo,
				{ text: "once" },
				change,
				authorization,
			)
			await checking.promise
			now = original.expires_at
			if (change === "erased") {
				f.custody.erase(credential)
			}
			release.resolve(true)
			if (change === "erased") {
				expect(await call).toMatchObject({ ok: false })
				expect(f.sent).toHaveLength(0)
				expect(upstream.methods).toEqual([])
				return
			}
			expect(await call).toMatchObject({ ok: true })
			expect(f.sent).toHaveLength(1)
			expect(upstream.methods.filter((method) => method === "tools/call")).toEqual(["tools/call"])
			expect(new Set(upstream.authorizations)).toEqual(new Set([`Bearer ${reply.access_token}`]))
			expect(f.credentials.authorization(credential)).toBe(authorization)
		},
	)

	it("renews an access token that lapses in flight and lists the tools once more", async () => {
		const upstream = await startScriptedMcpServer()
		closing.push(() => upstream.close())
		const f = fixture({ expires: 2000 + REFRESH_MARGIN_MS + 1000 })
		let rejected = 0
		let cancelled = 0
		const cleanup = Promise.withResolvers<void>()
		const vault = makeVaultMcp(
			f.custody,
			async (input, init) => {
				const request = new Request(input, init)
				if (request.headers.get("authorization") === `Bearer ${original.access_token}`) {
					rejected++
					const discarded = new ReadableStream({
						cancel() {
							cancelled++
							return cleanup.promise
						},
					})
					return new Response(discarded, { status: 401 })
				}
				return fetch(new Request(upstream.url, request))
			},
			f.credentials.resolve,
		)
		closing.push(() => vault.drop())
		const listing = vault.list(credential, "session", server, 100_000, "list")
		try {
			await expect.poll(() => upstream.authorizations.length, { timeout: 2500 }).toBeGreaterThan(0)
			expect(await listing).toMatchObject({
				ok: true,
				tools: expect.arrayContaining([expect.objectContaining({ name: "echo" })]),
			})
		} finally {
			vault.cancel("list")
			if (cancelled === 0) {
				cleanup.resolve()
			} else {
				cleanup.reject(new Error("The discarded stream failed to close."))
			}
			await listing
		}
		expect(cancelled).toBe(1)
		expect(rejected).toBe(1)
		expect(f.sent).toHaveLength(1)
		expect(upstream.authorizations.every((value) => value === `Bearer ${reply.access_token}`)).toBe(
			true,
		)
	})

	it("uses one rotating refresh for concurrent MCP tool calls after access expires", async ({
		task,
	}) => {
		let now = 2000
		const expires = 2000 + REFRESH_MARGIN_MS + 1000
		const oldBearer = `Bearer ${original.access_token}`
		const freshBearer = `Bearer ${reply.access_token}`
		const upstream = await startScriptedMcpServer({
			authorize: (authorization) => authorization === (now < expires ? oldBearer : freshBearer),
		})
		closing.push(() => upstream.close())
		const issuerReply = deferred<Response>()
		const f = fixture({ now: () => now, expires, fetch: () => issuerReply.promise })
		let expiredResolves = 0
		const vault = makeVaultMcp(
			f.custody,
			(input, init) => fetch(new Request(upstream.url, new Request(input, init))),
			(...args) => {
				if (now >= expires) {
					expiredResolves++
				}
				return f.credentials.resolve(...args)
			},
		)
		closing.push(() => vault.drop())
		const decodeList = Schema.decodeUnknownSync(McpListOutcome)
		const sessions = ["reading", "notes"] as const
		const discovered = await Promise.all(
			sessions.map(async (session) => {
				const result = decodeList(await vault.list(credential, session, server, 100_000, session))
				const tool = result.ok ? result.tools?.find(({ name }) => name === "echo") : undefined
				if (tool === undefined) {
					throw new Error(`The ${session} session did not discover echo: ${JSON.stringify(result)}`)
				}
				return { session, tool }
			}),
		)
		expect(f.sent).toHaveLength(0)
		expect(upstream.authorizations).toContain(oldBearer)
		now = expires
		const expiredToken = await fetch(upstream.url, {
			method: "POST",
			headers: { authorization: oldBearer, "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		})
		expect(expiredToken.status).toBe(401)
		const requestsBeforeRefresh = upstream.authorizations.length
		const pending = Promise.all(
			discovered.map(({ session, tool }) =>
				vault.call(credential, session, server, tool, { text: session }, session),
			),
		)
		try {
			await expect.poll(() => f.sent.length).toBe(1)
			expect(expiredResolves).toBe(2)
			expect(upstream.authorizations).toHaveLength(requestsBeforeRefresh)
		} finally {
			issuerReply.resolve(Response.json(reply))
			await pending
		}
		const results = await pending
		for (const [index, session] of sessions.entries()) {
			expect(results[index]).toMatchObject({
				ok: true,
				isError: false,
				content: [{ type: "text", text: expect.stringMatching(new RegExp(`^echo:${session}:.+`)) }],
			})
		}
		expect(f.sent).toHaveLength(1)
		expect(new URLSearchParams(await f.sent[0]!.text()).get("refresh_token")).toBe(
			original.refresh_token,
		)
		expect(upstream.methods.filter((method) => method === "tools/call")).toEqual([
			"tools/call",
			"tools/call",
		])
		expect(new Set(upstream.authorizations.slice(requestsBeforeRefresh))).toEqual(
			new Set([freshBearer]),
		)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { access_token: reply.access_token, refresh_token: reply.refresh_token },
		})
	})

	it("checks a resolved lease at the actual MCP fetch boundary after owner revocation", async () => {
		const f = fixture({ expires: null })
		let sent = 0
		const caller = makeMcpCaller({
			capacity: 1,
			fetch: async () => {
				sent++
				return new Response(null, { status: 401 })
			},
		})
		closing.push(() => caller.drop(() => true))
		const result = await caller.list(
			"session",
			{
				url: server,
				exit: async () => {
					const lease = await f.credentials.resolve(credential, server)
					if ("refused" in lease) {
						return lease
					}
					queueMicrotask(() => f.custody.erase(credential))
					return {
						headers: [["Authorization", `Bearer ${lease.held.token}`]],
						secrets: [lease.held.token],
						valid: lease.valid,
					}
				},
			},
			mcpCallScope(1, 100_000),
		)
		expect(result).toMatchObject({ ok: false })
		expect(sent).toBe(0)
	})

	it.each(["machine", "api"] as const)(
		"checks a resolved lease at the actual %s fetch boundary after owner revocation",
		async (surface) => {
			const f = fixture({ expires: null })
			let sent = 0
			const outgoing: typeof fetch = async () => {
				sent++
				return Response.json({ ok: true })
			}
			const resolve = async () => {
				const lease = await f.credentials.resolve(credential, server)
				queueMicrotask(() => f.custody.erase(credential))
				return lease
			}
			if (surface === "machine") {
				const response = await makeMachineFetch(
					f.custody,
					outgoing,
					resolve,
				)(new Request(server, { headers: { [CREDENTIAL_HEADER]: credential } }))
				expect(response.status).toBe(403)
			} else {
				expect(
					await makeVaultApi(
						f.custody,
						outgoing,
						resolve,
					)(credential, { url: server, method: "POST", headers: [] }),
				).toMatchObject({ ok: false })
			}
			expect(sent).toBe(0)
		},
	)

	it("shares one rotating refresh across concurrent callers and finishes it when a caller cancels", async ({
		task,
	}) => {
		const dispatched = deferred<void>()
		const release = deferred<Response>()
		const f = fixture({
			fetch: async () => {
				dispatched.resolve()
				return release.promise
			},
		})
		const cancelled = new AbortController()
		const first = f.credentials.resolve(credential, server, cancelled.signal)
		const others = Array.from({ length: 12 }, () => f.credentials.resolve(credential, server))
		await dispatched.promise
		cancelled.abort()
		expect(await first).toHaveProperty("refused")
		expect(f.sent).toHaveLength(1)
		const request = f.sent[0]!
		expect(request.url).toBe(profile.token_endpoint)
		expect(request.redirect).toBe("manual")
		expect(request.headers.get("authorization")).toBe(
			`Basic ${btoa(`${profile.client_id}:${profile.client_secret}`)}`,
		)
		const body = new URLSearchParams(await request.text())
		expect(Object.fromEntries(body)).toEqual({
			grant_type: "refresh_token",
			refresh_token: original.refresh_token,
			resource: server,
			scope: original.scope,
		})
		release.resolve(Response.json(reply))
		const results = await Promise.all(others)
		for (const result of results) {
			if ("refused" in result) {
				throw new Error(result.refused)
			}
			expect(result.held.token).toBe(reply.access_token)
			expect(result.valid()).toBe(true)
		}
		await Promise.all(f.retained)
		expect(f.sent).toHaveLength(1)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: {
				lifecycle: { phase: "ready" },
				access_token: reply.access_token,
				refresh_token: reply.refresh_token,
				scope: reply.scope,
				expires_at: 3_602_000,
			},
		})
	})

	it("checks the epoch again after the authoritative live check before sending any refresh token", async () => {
		const checking = deferred<void>()
		const release = deferred<boolean>()
		const f = fixture({
			live: () => {
				checking.resolve()
				return release.promise
			},
		})
		const pending = f.credentials.resolve(credential, server)
		await checking.promise
		f.custody.erase(credential)
		release.resolve(true)
		expect(await pending).toHaveProperty("refused")
		expect(f.sent).toHaveLength(0)
		expect(f.grants.read(credential)).toEqual({ type: "unavailable" })
	})

	it("keeps renewed tokens when the check that follows them gets no answer", async () => {
		let renewed = false
		let unanswered = false
		const f = fixture({
			fetch: async () => {
				renewed = true
				return Response.json(reply)
			},
			live: async () => {
				if (renewed && !unanswered) {
					unanswered = true
					throw new Error("The API Worker is unavailable.")
				}
				return true
			},
		})
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(unanswered).toBe(true)
		expect(f.sent).toHaveLength(1)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "ready" }, refresh_token: reply.refresh_token },
		})
	})

	it("asks to try again, not to reconnect, when a check gets no answer", async () => {
		const f = fixture({
			expires: 2000 + 3_600_000,
			live: async () => {
				throw new Error("The API Worker is unavailable.")
			},
		})
		const refused = await f.credentials.resolve(credential, server)
		expect(refused).toMatchObject({ refused: "The connection could not be checked. Try again." })
		expect(refused).not.toHaveProperty("reconnect")
		expect(f.sent).toHaveLength(0)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: { lifecycle: { phase: "ready" }, access_token: original.access_token },
		})
	})

	it("still asks to reconnect when the provider refuses the refresh token", async () => {
		const f = fixture({
			fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
		})
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			refused: `Credential ${credential} needs to be reconnected: its sign-in no longer works. Reconnect it in its vault, then try again.`,
			reconnect: true,
		})
	})

	it("renews from an answer with null fields and no token type, and keeps the refresh token it had", async () => {
		const f = fixture({
			fetch: async () =>
				Response.json({ access_token: reply.access_token, refresh_token: null, expires_in: null }),
		})
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(f.sent).toHaveLength(1)
		expect(f.grants.read(credential)).toMatchObject({
			type: "held",
			grant: {
				lifecycle: { phase: "ready" },
				access_token: reply.access_token,
				refresh_token: original.refresh_token,
				expires_at: null,
			},
		})
	})

	it("discards a late refresh after revocation commits before custody is erased", async ({
		task,
	}) => {
		let live = true
		const dispatched = deferred<void>()
		const response = deferred<Response>()
		const f = fixture({
			live: async () => live,
			fetch: () => {
				dispatched.resolve()
				return response.promise
			},
		})
		const pending = f.credentials.resolve(credential, server)
		await dispatched.promise
		live = false
		response.resolve(Response.json(reply))
		expect(await pending).toHaveProperty("refused")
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
		expect(f.sent).toHaveLength(1)
	})

	it("does not resurrect a rotating token when a late refresh reply follows static replacement", async () => {
		const dispatched = deferred<void>()
		const release = deferred<Response>()
		const f = fixture({
			fetch: async () => {
				dispatched.resolve()
				return release.promise
			},
		})
		const pending = f.credentials.resolve(credential, server)
		await dispatched.promise
		f.custody.put(credential, exactToken("new-static-token", server), "replace")
		f.credentials.changed(credential)
		release.resolve(Response.json(reply))
		expect(await pending).toHaveProperty("refused")
		const next = await f.credentials.resolve(credential, server)
		if ("refused" in next) {
			throw new Error(next.refused)
		}
		expect(next.held.token).toBe("new-static-token")
		expect(next.valid()).toBe(true)
		const stored = JSON.stringify(Array.from(f.db.sql.exec("SELECT * FROM oauth_grants")))
		for (const secret of [reply.access_token, reply.refresh_token, profile.client_secret]) {
			expect(stored).not.toContain(secret)
		}
	})

	it.each([
		["keeps a working grant", () => Response.json(reply), "ready"],
		[
			"ends the grant",
			() => Response.json({ error: "invalid_grant" }, { status: 400 }),
			"reauthorize",
		],
	] as const)(
		"retries an uncertain refresh once after eviction and %s on the provider's answer",
		async (_, answer, phase) => {
			const f = fixture({ fetch: async () => answer() })
			expect(f.grants.beginRefresh(credential, f.epoch, 0)).not.toBeNull()
			const reopened = makeOAuthCredentials(
				f.custody,
				makeOAuthGrantStore(f.db.sql, f.custody, testCustodyEncryption()),
				f.settings,
			)
			const first = await reopened.resolve(credential, server)
			expect(first).toMatchObject(phase === "ready" ? { held: { token: reply.access_token } } : {})
			expect(f.sent).toHaveLength(1)
			expect(new URLSearchParams(await f.sent[0]?.text()).get("refresh_token")).toBe(
				original.refresh_token,
			)
			expect(f.grants.read(credential)).toMatchObject({ grant: { lifecycle: { phase } } })
		},
	)

	it("reports a refresh abandoned by a restart as connected without erasing it", () => {
		const f = fixture()
		expect(f.grants.beginRefresh(credential, f.epoch, 0)).not.toBeNull()
		const reopened = makeOAuthCredentials(
			f.custody,
			makeOAuthGrantStore(f.db.sql, f.custody, testCustodyEncryption()),
			f.settings,
		)
		expect(reopened.status(credential)).toMatchObject({ state: "connected" })
		expect(f.grants.read(credential)).toMatchObject({
			grant: { lifecycle: { phase: "ready" }, refresh_token: original.refresh_token },
		})
		expect(f.sent).toHaveLength(0)
	})

	it("hands out a still-valid token when its early refresh fails", async () => {
		const f = fixture({
			expires: 2000 + 30_000,
			fetch: async () => new Response(null, { status: 503 }),
		})
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: original.access_token },
		})
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: original.access_token },
		})
		expect(f.sent).toHaveLength(1)
	})

	it("sends one token request for five rejected calls in five seconds", async () => {
		let now = 2000
		const f = fixture({ expires: null, now: () => now })
		const refusals: Array<string> = []
		for (let call = 0; call < 5; call++) {
			const lease = await f.credentials.resolve(credential, server)
			if ("refused" in lease) {
				refusals.push(lease.refused)
			} else {
				lease.rejected?.()
			}
			now += 1000
		}
		expect(f.sent).toHaveLength(1)
		expect(refusals).toEqual(Array(3).fill("The server rejected a fresh token. Try again shortly."))
		now += REJECTION_REFRESH_INTERVAL_MS
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(f.sent).toHaveLength(2)
	})

	it("never brakes a refresh that is due by the clock", async () => {
		let now = 2000
		const f = fixture({
			expires: null,
			now: () => now,
			fetch: async () => Response.json({ ...reply, expires_in: 10 }),
		})
		const first = await f.credentials.resolve(credential, server)
		if ("refused" in first) {
			throw new Error(first.refused)
		}
		first.rejected?.()
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		const second = await f.credentials.resolve(credential, server)
		if ("refused" in second) {
			throw new Error(second.refused)
		}
		second.rejected?.()
		now += 10_000
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(f.sent).toHaveLength(2)
	})

	it("marks a rejected access token for the next request and ignores an old rejection after rotation", async () => {
		const f = fixture({ expires: null })
		const first = await f.credentials.resolve(credential, server)
		if ("refused" in first) {
			throw new Error(first.refused)
		}
		expect(f.sent).toHaveLength(0)
		first.rejected?.()
		expect(first.valid()).toBe(false)
		const next = await f.credentials.resolve(credential, server)
		if ("refused" in next) {
			throw new Error(next.refused)
		}
		expect(next.held.token).toBe(reply.access_token)
		first.rejected?.()
		expect(next.valid()).toBe(true)
		expect(f.sent).toHaveLength(1)
	})

	it("invalidates a held static lease when owner authorization starts without sending its placeholder", async () => {
		const f = fixture()
		f.custody.put(credential, exactToken("temporary-static", server), "replace")
		const staticLease = await f.credentials.resolve(credential, server)
		if ("refused" in staticLease) {
			throw new Error(staticLease.refused)
		}
		f.grants.beginAuthorization(credential, profile)
		expect(staticLease.valid()).toBe(false)
		expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
		expect(await f.credentials.resolve(credential, "https://other.example/mcp")).toHaveProperty(
			"refused",
		)
		expect(f.sent).toHaveLength(0)
	})

	it.each([
		[307, false, "redirected its token request"],
		[200, true, "response was too large"],
	] as const)(
		"settles refused token response %d before a body starts closing",
		async (status, failCleanup, message) => {
			const entered = deferred<void>()
			const cleanup = deferred<void>()
			let cancels = 0
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					if (status === 200) {
						controller.enqueue(new Uint8Array(128 * 1024 + 1))
					}
				},
				cancel() {
					cancels += 1
					entered.resolve()
					return cleanup.promise.then(() => {
						if (failCleanup) {
							throw new Error("Fixture stream cleanup failed")
						}
					})
				},
			})
			const response = new Response(body, { status })
			const f = fixture({ fetch: async () => response })
			const first = f.credentials.resolve(credential, server)
			const second = f.credentials.resolve(credential, server)
			try {
				await entered.promise
				await vi.waitFor(async () => {
					expect(await Promise.race([first, Promise.resolve("pending")])).toHaveProperty("refused")
					expect(await Promise.race([second, Promise.resolve("pending")])).toHaveProperty("refused")
				})
				expect(cancels).toBe(1)
				expect(body.locked).toBe(false)
				expect(f.grants.read(credential)).toMatchObject({
					grant: { lifecycle: { phase: "ready" }, refresh_token: original.refresh_token },
				})
				expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
				expect(f.sent).toHaveLength(1)
				await expect(
					oauthFetch(
						async () =>
							new Response(status === 200 ? new Uint8Array(128 * 1024 + 1) : null, { status }),
					)(profile.token_endpoint),
				).rejects.toThrow(message)
			} finally {
				cleanup.resolve()
				await Promise.allSettled([first, second])
			}
		},
	)

	const tokenError = (status: number, body: unknown, headers?: HeadersInit) => () =>
		Response.json(body, { status, ...(headers === undefined ? {} : { headers }) })
	it.each([
		[
			"permission escalation",
			"ended",
			"grant_changed",
			() => Response.json({ ...reply, scope: "admin" }),
		],
		[
			"invalid token type",
			"ended",
			"grant_changed",
			() => Response.json({ ...reply, token_type: "Other" }),
		],
		[
			"expired response",
			"ended",
			"grant_changed",
			() => Response.json({ ...reply, expires_in: 0 }),
		],
		[
			"reflected private error",
			"ended",
			"invalid_grant",
			tokenError(400, { error: "invalid_grant", error_description: original.refresh_token }),
		],
		[
			"200 dead-token error",
			"ended",
			"bad_refresh_token",
			tokenError(200, { error: "bad_refresh_token" }),
		],
		["401 revoked token", "ended", "token_revoked", tokenError(401, { error: "token_revoked" })],
		["503 invalid_grant", "retry", "server_error", tokenError(503, { error: "invalid_grant" })],
		[
			"429 with Retry-After",
			"retry",
			"rate_limited",
			tokenError(429, { error: "invalid_grant" }, { "retry-after": "5" }),
		],
		["408", "retry", "timeout", () => new Response(null, { status: 408 })],
		[
			"401 invalid_client",
			"retry",
			"client_rejected",
			tokenError(401, { error: "invalid_client" }),
		],
		[
			"400 temporarily_unavailable",
			"retry",
			"unrecognised",
			tokenError(400, { error: "temporarily_unavailable" }),
		],
		["400 without a body", "retry", "unrecognised", () => new Response(null, { status: 400 })],
		[
			"200 without an access token",
			"retry",
			"network",
			() => Response.json({ token_type: "Bearer" }),
		],
		[
			"redirect",
			"retry",
			"network",
			() =>
				new Response(null, { status: 307, headers: { location: "https://other.example/token" } }),
		],
		["oversized response", "retry", "network", () => new Response("x".repeat(128 * 1024 + 1))],
		["network failure", "retry", "network", () => Promise.reject(new TypeError("fetch failed"))],
	] as const)(
		"%s %s the grant as %s without replaying or exposing provider errors",
		async (_, outcome, reason, response) => {
			let now = 2000
			const f = fixture({ fetch: async () => response(), now: () => now })
			const first = await f.credentials.resolve(credential, server)
			expect(first).toHaveProperty("refused")
			now += 999
			const second = await f.credentials.resolve(credential, server)
			expect(second).toHaveProperty("refused")
			for (const result of [first, second]) {
				expect(JSON.stringify(result)).not.toContain(original.refresh_token)
				expect(JSON.stringify(result)).not.toContain(original.access_token)
				expect(JSON.stringify(result)).not.toContain(profile.client_secret)
			}
			expect(f.sent).toHaveLength(1)
			expect(f.credentials.status(credential)).toMatchObject({
				state: outcome === "ended" ? "reconnect" : "connected",
				reason,
			})
			expect(f.grants.read(credential)).toMatchObject({
				grant: { last_failure: { reason, at: 2000, ended: outcome === "ended" } },
			})
			expect(f.grants.read(credential)).toMatchObject(
				outcome === "ended"
					? {
							type: "held",
							grant: {
								lifecycle: { phase: "reauthorize" },
								access_token: null,
								refresh_token: null,
							},
						}
					: {
							type: "held",
							grant: {
								lifecycle: { phase: "ready" },
								access_token: original.access_token,
								refresh_token: original.refresh_token,
							},
						},
			)
		},
	)

	describe("when the service refuses the client", () => {
		const CURRENT = "private-current-secret"
		const secretOf = (request: Request | undefined) =>
			atob(request?.headers.get("authorization")?.replace("Basic ", "") ?? "").split(":")[1]
		const refusing = (
			answers: ReadonlyArray<() => Response | Promise<Response>>,
			clientSecrets: () => Promise<ReadonlyArray<string>>,
		) => {
			let now = 2000
			let count = 0
			const f = fixture({
				now: () => now,
				clientSecrets,
				fetch: async () => {
					const answer = answers[count]
					count += 1
					return answer === undefined ? Response.json(reply) : answer()
				},
			})
			return {
				...f,
				later: () => {
					now += 60_000
				},
				secrets: () => f.sent.map(secretOf),
			}
		}
		const clientError = tokenError(401, { error: "invalid_client" })
		const kept = {
			type: "held",
			grant: { lifecycle: { phase: "ready" }, refresh_token: original.refresh_token },
		}

		it.each([
			["invalid_client", clientError],
			["an unknown code", tokenError(400, { error: "wrong_app_secret" })],
			["an unknown code and status 200", tokenError(200, { error: "wrong_app_secret" })],
			["no code", () => new Response(null, { status: 401 })],
		] as const)(
			"asks once more with the current secret after %s and keeps it",
			async (_, first) => {
				const f = refusing([first], async () => [CURRENT])
				expect(await f.credentials.resolve(credential, server)).toMatchObject({
					held: { token: reply.access_token },
				})
				expect(f.secrets()).toEqual([profile.client_secret, CURRENT])
				expect(f.grants.read(credential)).toMatchObject({
					grant: { profile: { client_secret: CURRENT }, refresh_token: reply.refresh_token },
				})
			},
		)

		it("takes the last updated secret that differs from the refused one", async () => {
			const f = refusing([clientError], async () => [
				profile.client_secret,
				CURRENT,
				"private-earlier-secret",
			])
			expect(await f.credentials.resolve(credential, server)).toHaveProperty("held")
			expect(f.secrets()).toEqual([profile.client_secret, CURRENT])
		})

		it.each([
			["the client again", clientError, "client_rejected"],
			["for another reason", tokenError(400, { error: "wrong_app_secret" }), "unrecognised"],
			["with a server error", tokenError(503, { error: "invalid_client" }), "server_error"],
			["by losing the connection", () => Promise.reject(new TypeError("fetch failed")), "network"],
		] as const)("keeps the grant when the second request fails %s", async (_, second, reason) => {
			const f = refusing([clientError, second, clientError], async () => [CURRENT])
			expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
			expect(f.sent).toHaveLength(2)
			expect(f.grants.read(credential)).toMatchObject(kept)
			expect(f.credentials.status(credential)).toMatchObject({ state: "connected", reason })
			f.later()
			expect(await f.credentials.resolve(credential, server)).toMatchObject({
				held: { token: reply.access_token },
			})
			expect(f.secrets().slice(2)).toEqual([profile.client_secret, CURRENT])
		})

		it("ends the grant when the service ends it on the second request", async () => {
			const f = refusing([clientError, tokenError(400, { error: "invalid_grant" })], async () => [
				CURRENT,
			])
			expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
			expect(f.credentials.status(credential)).toMatchObject({
				state: "reconnect",
				reason: "invalid_grant",
			})
		})

		it.each([
			["is unchanged", async () => [profile.client_secret, profile.client_secret]],
			["is not held", async () => []],
			["cannot be read", () => Promise.reject(new Error("unreachable"))],
		] as const)("sends one request when the current secret %s", async (_, clientSecrets) => {
			const f = refusing([tokenError(400, { error: "wrong_app_secret" })], clientSecrets)
			expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
			expect(f.sent).toHaveLength(1)
			expect(f.grants.read(credential)).toMatchObject(kept)
		})

		it.each([
			["server error", tokenError(500, { error: "invalid_client" })],
			["lost connection", () => Promise.reject(new TypeError("fetch failed"))],
			["ended grant", tokenError(400, { error: "invalid_grant" })],
			["rate limit", tokenError(429, { error: "invalid_client" })],
			["timeout", tokenError(408, { error: "invalid_client" })],
		] as const)("does not read the current secret after a first %s", async (_, first) => {
			let read = 0
			const f = refusing([first], async () => {
				read += 1
				return [CURRENT]
			})
			expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
			expect(f.sent).toHaveLength(1)
			expect(read).toBe(0)
		})
	})

	it("waits for Retry-After, then refreshes once and clears the wait", async () => {
		let now = 2000
		let status = 429
		const f = fixture({
			now: () => now,
			fetch: async () =>
				status === 429
					? Response.json({ error: "slow_down" }, { status, headers: { "retry-after": "30" } })
					: Response.json(reply),
		})
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			refused: "The connection could not be refreshed. Try again.",
		})
		expect(f.grants.read(credential)).toMatchObject({ grant: { refresh_retry_at: 32_000 } })
		now = 31_999
		expect(await f.credentials.resolve(credential, server)).toHaveProperty("refused")
		expect(f.sent).toHaveLength(1)
		now = 32_000
		status = 200
		expect(await f.credentials.resolve(credential, server)).toMatchObject({
			held: { token: reply.access_token },
		})
		expect(f.sent).toHaveLength(2)
		const stored = f.grants.read(credential)
		expect(stored.type === "held" && "refresh_retry_at" in stored.grant).toBe(false)
	})

	describe("reconnect-required notices", () => {
		const noticed = (answers: Array<boolean> = []) => {
			const calls: Array<[string, number, string]> = []
			return {
				calls,
				notify: async (credentialId: string, epoch: number, reason: string) => {
					calls.push([credentialId, epoch, reason])
					return answers.shift() ?? true
				},
			}
		}
		const settled = (f: ReturnType<typeof fixture>) => Promise.all(f.retained)

		it("sends one notice per ended grant", async () => {
			const notice = noticed()
			const f = fixture({
				notify: notice.notify,
				fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
			})
			await f.credentials.resolve(credential, server)
			await settled(f)
			await f.credentials.resolve(credential, server)
			f.credentials.status(credential)
			await settled(f)
			expect(notice.calls).toEqual([[credential, f.epoch + 1, "invalid_grant"]])
		})

		it("sends no notice while a refresh waits to retry", async () => {
			const notice = noticed()
			const f = fixture({
				notify: notice.notify,
				fetch: async () => new Response(null, { status: 503 }),
			})
			await f.credentials.resolve(credential, server)
			f.credentials.status(credential)
			await settled(f)
			expect(notice.calls).toEqual([])
		})

		it("retries a failed notice on the next status read until one is delivered", async () => {
			const notice = noticed([false])
			const f = fixture({
				notify: async (...args) => {
					if (notice.calls.length === 1) {
						notice.calls.push(args)
						throw new Error("The API Worker is unavailable.")
					}
					return notice.notify(...args)
				},
				fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
			})
			await f.credentials.resolve(credential, server)
			await settled(f)
			f.credentials.status(credential)
			await settled(f)
			f.credentials.status(credential)
			await settled(f)
			f.credentials.status(credential)
			await settled(f)
			expect(notice.calls).toHaveLength(3)
			expect(f.grants.read(credential)).toMatchObject({
				grant: { notified_epoch: f.epoch + 1 },
			})
		})

		it("sends a second notice when a reconnected grant ends again", async () => {
			const notice = noticed()
			const f = fixture({
				notify: notice.notify,
				fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
			})
			await f.credentials.resolve(credential, server)
			await settled(f)
			const epoch = f.grants.beginAuthorization(credential, profile)
			if (epoch === null || !f.grants.commitAuthorization(credential, epoch, original)) {
				throw new Error("Reconnect failed")
			}
			await f.credentials.resolve(credential, server)
			await settled(f)
			expect(notice.calls.map(([, epochOf, reason]) => [epochOf, reason])).toEqual([
				[f.epoch + 1, "invalid_grant"],
				[epoch + 1, "invalid_grant"],
			])
		})
	})
})
