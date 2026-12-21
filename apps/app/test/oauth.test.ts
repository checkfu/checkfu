import { dashboardSecret, fixtureSessions } from "./helpers/DashboardSession.ts"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { OAuthStartRequest } from "../../api/src/Connection/OAuthCalls.ts"
import { makeOAuthOwner } from "../../api/src/Connection/OAuthOwner.ts"
import { makeOAuthAuthorizations } from "../../api/src/Connection/OAuthAuthorizations.ts"
import { makeOAuthGrantStore } from "../../api/src/Connection/OAuthGrantStore.ts"
import { makeOAuthCredentials } from "../../api/src/Connection/OAuthCredentials.ts"
import { makeSecretCustody } from "../../api/src/Connection/SecretCustody.ts"
import {
	makeCustodyDatabase,
	exactToken,
	testCustodyEncryption,
} from "../../api/test/helpers/CustodyDatabase.ts"
import { makeOAuthProvider } from "../../api/test/helpers/OAuthProvider.ts"
import { readOAuthForm } from "../src/oauth-form.ts"
import worker from "../worker.ts"

const origin = "https://dashboard.workspace.test"
const key = "private-dashboard-key"
const closing: Array<() => void> = []
afterEach(() => {
	for (const close of closing.splice(0)) {
		close()
	}
	vi.useRealTimers()
})

const fixture = (
	settings: { readonly identifiesIssuer?: boolean; readonly requiresClient?: boolean } = {},
) => {
	const db = makeCustodyDatabase()
	closing.push(db.close)
	const provider = makeOAuthProvider({ now: Date.now, ...settings })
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
	const attempts = makeOAuthAuthorizations(db.sql, grants, Date.now, encryption)
	const options = {
		fetch: provider.fetch,
		now: Date.now,
		live: async () => true,
		access: async () => "held" as const,
		reserve: async (write: () => boolean) => db.sql.transaction(write),
		changed: (id: string) => owner.changed(id),
		retain: (_promise: Promise<void>) => {},
		encryption,
	}
	const owner = makeOAuthOwner(db.sql, custody, grants, attempts, options)
	const credentials = makeOAuthCredentials(custody, grants, options)
	const starts: Array<OAuthStartRequest> = []
	const stages: Array<ReadonlyArray<unknown>> = []
	const confirmations: Array<ReadonlyArray<unknown>> = []
	const env = {
		CHECKFU_DASHBOARD_SECRET: dashboardSecret,
		ASSETS: { fetch: async () => new Response("dashboard") },
		API: { fetch: async () => new Response(null, { status: 404 }) },
		OWNER_API: {
			dashboardSession: fixtureSessions(key),
			startMcpAuthorization: async (request: OAuthStartRequest) => {
				starts.push(request)
				const result = await owner.begin({
					...request,
					credential: "vcrd_tools",
					auth: exactToken("unused", provider.server).auth,
				})
				return { ...result, credential_id: "vcrd_tools" }
			},
			stageMcpAuthorization: async (
				vault: string,
				id: string,
				nonce: string,
				state: string,
				code: string | null,
				issuer: string | null,
				redirect: string,
			) => {
				stages.push([vault, id, nonce, state, code, issuer, redirect])
				return code === null
					? owner.deny(id, nonce, state, issuer ?? undefined, redirect)
					: owner.stage(id, nonce, state, code, issuer ?? undefined, redirect)
			},
			confirmMcpAuthorization: async (
				vault: string,
				id: string,
				nonce: string,
				browser: string,
			) => {
				confirmations.push([vault, id, nonce, browser])
				return owner.confirm(id, nonce, browser)
			},
			mcpAuthorizationStatus: async (_vault: string, credential: string) =>
				credentials.status(credential),
		},
	}
	const signIn = async () => {
		const response = await worker.fetch(
			new Request(origin + "/auth/sign-in", {
				method: "POST",
				headers: { origin },
				body: new URLSearchParams({ key }),
			}),
			env,
		)
		return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
	}
	const start = async (session: string, fields: Readonly<Record<string, string>> = {}) => {
		const response = await worker.fetch(
			new Request(origin + "/connections/start", {
				method: "POST",
				headers: { origin, cookie: session },
				body: new URLSearchParams({
					vault_id: "vlt_tools",
					server_url: provider.server,
					...fields,
				}),
			}),
			env,
		)
		const result: unknown = response.headers.get("content-type")?.includes("application/json")
			? await response.clone().json()
			: undefined
		const authorization =
			typeof result === "object" &&
			result !== null &&
			"url" in result &&
			typeof result.url === "string"
				? new URL(result.url)
				: undefined
		return {
			response,
			result,
			authorization,
			cookie: (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
		}
	}
	const visit = (url: string | URL, cookie: string) =>
		worker.fetch(new Request(url, { headers: { cookie } }), env)
	const confirm = (location: string, cookie: string, submittedOrigin = origin) => {
		const body = new URL(location, origin).searchParams
		return worker.fetch(
			new Request(origin + "/connections/confirm", {
				method: "POST",
				headers: { origin: submittedOrigin, cookie },
				body,
			}),
			env,
		)
	}
	return {
		env,
		provider,
		custody,
		grants,
		credentials,
		starts,
		stages,
		confirmations,
		signIn,
		start,
		visit,
		confirm,
	}
}
const requiredUrl = (url: URL | undefined): URL => {
	if (url === undefined) {
		throw new Error("The authorization request was not produced.")
	}
	return url
}

it("lists tools only for a signed-in same-origin request with one valid target", async () => {
	const f = fixture()
	const session = await f.signIn()
	const input = {
		vault_id: "vlt_tools",
		credential_id: "vcrd_tools",
		server_url: f.provider.server,
	}
	const list = vi.fn(async (_: unknown) => ({ status: "listed", tools: [] }))
	const env = { ...f.env, OWNER_API: { ...f.env.OWNER_API, previewMcpTools: list } }
	const preview = (cookie: string, submittedOrigin: string, body = new URLSearchParams(input)) =>
		worker.fetch(
			new Request(origin + "/connections/tools", {
				method: "POST",
				headers: { cookie, origin: submittedOrigin },
				body,
			}),
			env,
		)
	expect((await preview("", origin)).status).toBe(401)
	expect((await preview(session, "https://other.example")).status).toBe(403)
	const ambiguous = new URLSearchParams(input)
	ambiguous.append("server_url", "https://other.example/mcp")
	expect((await preview(session, origin, ambiguous)).status).toBe(400)
	const publicInput = { access: "public", server_url: f.provider.server, tool_name: "get_issue" }
	const duplicateTool = new URLSearchParams(publicInput)
	duplicateTool.append("tool_name", "echo")
	const duplicateAccess = new URLSearchParams(publicInput)
	duplicateAccess.append("access", "vault")
	for (const body of [
		new URLSearchParams({ ...input, access: "public" }),
		new URLSearchParams({ ...input, access: "other" }),
		duplicateTool,
		duplicateAccess,
	]) {
		expect((await preview(session, origin, body)).status).toBe(400)
	}
	expect(list).not.toHaveBeenCalled()
	const response = await preview(session, origin)
	expect(response.headers.get("cache-control")).toBe("no-store")
	expect(await response.json()).toEqual({ status: "listed", tools: [] })
	expect(list).toHaveBeenCalledExactlyOnceWith(input)
	const anonymous = await preview(session, origin, new URLSearchParams(publicInput))
	expect(await anonymous.json()).toEqual({ status: "listed", tools: [] })
	expect(anonymous.headers.get("cache-control")).toBe("no-store")
	expect(list).toHaveBeenNthCalledWith(2, publicInput)
})

it("previews an OpenAPI document only in the signed-in dashboard and bounds the request", async () => {
	const f = fixture()
	const session = await f.signIn()
	const outcome = { ok: false, status: 400, message: "Unsupported OpenAPI document." }
	const compile = vi.fn(async (_: unknown) => outcome)
	const env = { ...f.env, OWNER_API: { ...f.env.OWNER_API, previewOpenApi: compile } }
	const input = { type: "openapi_toolset", name: "inventory", document: {} }
	const preview = (cookie: string, submittedOrigin: string, body = JSON.stringify(input)) =>
		worker.fetch(
			new Request(origin + "/dashboard/openapi-preview", {
				method: "POST",
				headers: { cookie, origin: submittedOrigin, "content-type": "application/json" },
				body,
			}),
			env,
		)
	expect((await preview("", origin)).status).toBe(401)
	expect((await preview(session, "https://other.example")).status).toBe(403)
	expect((await preview(session, origin, "[]")).status).toBe(400)
	expect((await preview(session, origin, "x".repeat(5 * 1024 * 1024))).status).toBe(413)
	expect(compile).not.toHaveBeenCalled()
	const response = await preview(session, origin)
	expect(response.headers.get("cache-control")).toBe("no-store")
	expect(response.status).toBe(400)
	expect(await response.json()).toEqual(outcome)
	expect(compile).toHaveBeenCalledExactlyOnceWith(input)
})

describe(
	"dashboard owner authorization with production custody and PKCE",
	{ tags: ["acceptance"] },
	() => {
		it.each([true, false])(
			"stages a cross-site callback and requires the original browser's confirmation (issuer response: %s)",
			async (identifiesIssuer) => {
				const f = fixture({ identifiesIssuer })
				const session = await f.signIn()
				const started = await f.start(session)
				expect(started.response.status).toBe(200)
				expect(started.response.headers.get("set-cookie")).toContain(
					"HttpOnly; Secure; SameSite=Lax; Max-Age=300",
				)
				const authorization = requiredUrl(started.authorization)
				const callback = f.provider.authorize(authorization)
				const metadataUrl = authorization.searchParams.get("client_id") ?? ""
				const metadata = await f.visit(metadataUrl, "")
				expect(await metadata.json()).toMatchObject({
					client_id: metadataUrl,
					redirect_uris: [callback.origin + callback.pathname],
				})
				const response = await f.visit(callback, started.cookie)
				expect(response.status).toBe(303)
				expect(response.headers.get("referrer-policy")).toBe("no-referrer")
				expect(f.provider.counts()).toEqual({ exchanges: 0, refreshes: 0 })
				const location = response.headers.get("location") ?? ""
				expect(location).not.toContain("private-code")
				const page = await f.visit(new URL(location, origin), started.cookie)
				expect(page.status).toBe(200)
				expect(page.headers.get("referrer-policy")).toBe("same-origin")
				expect(await page.text()).not.toMatch(
					/private-code|code_verifier|private-access|private-refresh/u,
				)
				expect(f.confirmations).toHaveLength(0)
				expect((await f.confirm(location, started.cookie)).status).toBe(401)
				const anotherBrowser = await f.signIn()
				expect((await f.confirm(location, `${anotherBrowser}; ${started.cookie}`)).status).toBe(409)
				expect(f.provider.counts().exchanges).toBe(0)
				const connected = await f.confirm(location, `${session}; ${started.cookie}`)
				expect(connected.status).toBe(303)
				expect(connected.headers.get("location")).toBe("/vaults/vlt_tools")
				expect(connected.headers.get("set-cookie")).toContain("Max-Age=0")
				expect((await f.confirm(location, `${session}; ${started.cookie}`)).status).toBe(303)
				expect(f.provider.counts()).toEqual({ exchanges: 1, refreshes: 0 })
				const lease = await f.credentials.resolve("vcrd_tools", f.provider.server)
				if ("refused" in lease) {
					throw new Error(lease.refused)
				}
				expect(f.provider.accepts(`Bearer ${lease.held.token}`)).toBe(true)
				expect(f.custody.read("vcrd_tools")?.token).not.toBe(lease.held.token)
				const status = await f.visit(
					origin + "/connections/status?vault=vlt_tools&credential=vcrd_tools",
					session,
				)
				expect(await status.json()).toMatchObject({ state: "connected" })
			},
		)
		it.each(["cookie", "state", "redirect", "duplicates"] as const)(
			"rejects a forged callback before private RPC dispatch: %s",
			async (kind) => {
				const f = fixture()
				const started = await f.start(await f.signIn())
				const callback = f.provider.authorize(requiredUrl(started.authorization))
				let cookie = started.cookie
				if (kind === "cookie") {
					cookie = cookie.slice(0, -1) + "!"
				}
				if (kind === "state") {
					callback.searchParams.set("state", (callback.searchParams.get("state") ?? "") + "a")
				}
				if (kind === "redirect") {
					callback.pathname += "/" + "a".repeat(64)
				}
				if (kind === "duplicates") {
					callback.searchParams.append("code", "injected")
				}
				expect((await f.visit(callback, cookie)).status).toBe(400)
				expect(f.stages).toHaveLength(0)
				expect(f.provider.counts().exchanges).toBe(0)
			},
		)
		it("refuses expired callbacks and cross-origin confirmation without spending a code", async () => {
			vi.useFakeTimers({ toFake: ["Date"] })
			const f = fixture()
			const session = await f.signIn()
			const started = await f.start(session)
			const callback = f.provider.authorize(requiredUrl(started.authorization))
			const received = await f.visit(callback, started.cookie)
			const location = received.headers.get("location") ?? ""
			expect(
				(await f.confirm(location, `${session}; ${started.cookie}`, "https://other.provider.test"))
					.status,
			).toBe(403)
			vi.setSystemTime(Date.now() + 300_001)
			expect((await f.visit(callback, started.cookie)).status).toBe(400)
			expect((await f.confirm(location, `${session}; ${started.cookie}`)).status).toBe(400)
			expect(f.confirmations).toHaveLength(0)
			expect(f.provider.counts().exchanges).toBe(0)
		})
		it("treats provider denial as a terminal attempt and never redeems it", async () => {
			const f = fixture()
			const session = await f.signIn()
			const started = await f.start(session)
			const callback = f.provider.authorize(requiredUrl(started.authorization))
			callback.searchParams.delete("code")
			callback.searchParams.set("error", "access_denied")
			const received = await f.visit(callback, started.cookie)
			expect(received.status).toBe(303)
			expect(
				(await f.confirm(received.headers.get("location") ?? "", `${session}; ${started.cookie}`))
					.status,
			).toBe(409)
			expect(f.provider.counts().exchanges).toBe(0)
			expect(f.grants.read("vcrd_tools")).toMatchObject({
				type: "held",
				grant: { lifecycle: { phase: "reauthorize" } },
			})
		})
		it("returns the exact issuer-specific callback for manual client registration without holding a usable marker", async () => {
			const f = fixture({ identifiesIssuer: false, requiresClient: true })
			const session = await f.signIn()
			const failed = await f.start(session)
			expect(failed.response.status).toBe(409)
			expect(failed.result).toMatchObject({
				type: "refused",
				reason: "client_required",
				redirect_uri: expect.stringMatching(/\/connections\/callback\/[a-f0-9]{64}$/u),
			})
			expect(f.custody.read("vcrd_tools")).toBeNull()
			const retry = await f.start(session, {
				credential_id: "vcrd_tools",
				client_id: "manual-client",
			})
			expect(retry.response.status).toBe(200)
			const callback = f.provider.authorize(requiredUrl(retry.authorization))
			const received = await f.visit(callback, retry.cookie)
			expect(
				(await f.confirm(received.headers.get("location") ?? "", `${session}; ${retry.cookie}`))
					.status,
			).toBe(303)
			expect(f.provider.counts().exchanges).toBe(1)
		})
		it("refreshes the authorized connection once for simultaneous subsequent callers and invalidates it on erasure", async () => {
			vi.useFakeTimers({ toFake: ["Date"] })
			const f = fixture()
			const session = await f.signIn()
			const started = await f.start(session)
			const received = await f.visit(
				f.provider.authorize(requiredUrl(started.authorization)),
				started.cookie,
			)
			await f.confirm(received.headers.get("location") ?? "", `${session}; ${started.cookie}`)
			vi.setSystemTime(Date.now() + 60_001)
			const leases = await Promise.all(
				Array.from({ length: 8 }, () => f.credentials.resolve("vcrd_tools", f.provider.server)),
			)
			for (const lease of leases) {
				if ("refused" in lease) {
					throw new Error(lease.refused)
				}
				expect(f.provider.accepts(`Bearer ${lease.held.token}`)).toBe(true)
			}
			expect(f.provider.counts()).toEqual({ exchanges: 1, refreshes: 1 })
			f.custody.erase("vcrd_tools")
			for (const lease of leases) {
				if (!("refused" in lease)) {
					expect(lease.valid()).toBe(false)
				}
			}
			expect(await f.credentials.resolve("vcrd_tools", f.provider.server)).toHaveProperty("refused")
		})
		it("requires a signed-in owner to start, and contains private RPC failures", async () => {
			const f = fixture()
			expect((await f.start("")).response.status).toBe(401)
			const session = await f.signIn()
			f.env.OWNER_API.startMcpAuthorization = async () => {
				throw new Error("private-code private-client-secret private-access")
			}
			const failed = await f.start(session)
			expect(failed.response.status).toBe(502)
			expect(await failed.response.text()).not.toContain("private-")
		})
	},
)

it("starts a catalog API sign-in with the service and its settings, and binds the attempt cookie", async () => {
	const f = fixture()
	const session = await f.signIn()
	const callback = `${origin}/connections/callback/${"a".repeat(64)}`
	f.env.OWNER_API.startMcpAuthorization = async (request: OAuthStartRequest) => {
		f.starts.push(request)
		const url = new URL("https://github.com/login/oauth/authorize")
		url.searchParams.set("redirect_uri", callback)
		return { type: "redirect", url: url.href, credential_id: "vcrd_github" }
	}
	const post = (fields: ReadonlyArray<readonly [string, string]>) =>
		worker.fetch(
			new Request(origin + "/connections/start", {
				method: "POST",
				headers: { origin, cookie: session },
				body: new URLSearchParams([["vault_id", "vlt_tools"], ...fields.map(([k, v]) => [k, v])]),
			}),
			f.env,
		)
	const started = await post([
		["service", "github"],
		["setting.region", "eu"],
		["client_id", "Iv1.fixture"],
		["client_secret", "private-client-secret"],
	])
	expect(started.status).toBe(200)
	expect(started.headers.get("set-cookie")).toContain("__Host-checkfu_oauth_")
	expect(f.starts).toMatchObject([
		{
			vault_id: "vlt_tools",
			service: "github",
			settings: { region: "eu" },
			client: { id: "Iv1.fixture", secret: "private-client-secret" },
		},
	])
	expect(f.starts[0]).not.toHaveProperty("server_url")
	for (const refused of [
		[
			["service", "github"],
			["server_url", f.provider.server],
		],
		[["service", "GitHub"]],
		[
			["server_url", f.provider.server],
			["setting.region", "eu"],
		],
		[
			["service", "github"],
			["setting.Region", "eu"],
		],
	] as const) {
		expect((await post(refused)).status).toBe(400)
	}
	expect(f.starts).toHaveLength(1)
})

it("refuses a malformed OAuth start form before contacting the provider", async () => {
	const f = fixture()
	const session = await f.signIn()
	const response = await worker.fetch(
		new Request(origin + "/connections/start", {
			method: "POST",
			headers: {
				origin,
				cookie: session,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new Uint8Array([0xc3]),
		}),
		f.env,
	)
	expect(response.status).toBe(400)
	expect(f.starts).toHaveLength(0)
})

it("bounds the shared OAuth form reader by bytes and refuses malformed UTF-8", async () => {
	const read = (body: BodyInit) =>
		readOAuthForm(
			new Request(origin, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
				body,
			}),
		)
	const state = "x".repeat(196_608 - "state=".length)
	expect((await read(`state=${state}`))?.get("state")).toBe(state)
	await expect(read(`state=${state}x`)).resolves.toBeUndefined()
	await expect(read(new Uint8Array([0xff]))).resolves.toBeUndefined()
})
