import { dashboardSecret, fixtureSessions } from "./helpers/DashboardSession.ts"
import { createHash } from "node:crypto"
import { THEME_SCRIPT } from "@checkfu/ui/theme-script"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	DASHBOARD_SCOPE_REQUEST,
	OTHER_KEY,
} from "../session-scope.ts"
import { DASHBOARD_KEY_HEADER, DASHBOARD_WORKSPACE_HEADER } from "../tab-key.ts"
import worker from "../worker.ts"

const KEY = "sk-test"
const ORIGIN = "https://app.example"

const makeEnv = (apiKey: string | null = KEY) => {
	const seen: Array<Request> = []
	const api = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init)
		seen.push(request)
		const accepted = request.headers.get("authorization")?.startsWith("Bearer cfds_")
		return Promise.resolve(new Response(null, { status: accepted ? 200 : 401 }))
	}
	const assets = (): Promise<Response> => Promise.resolve(new Response("index"))
	return {
		env: {
			API: { fetch: api },
			ASSETS: { fetch: assets },
			...(apiKey === null
				? {}
				: {
						CHECKFU_DASHBOARD_SECRET: dashboardSecret,
						OWNER_API: { dashboardSession: fixtureSessions(apiKey) },
					}),
		},
		seen,
	}
}

const signIn = (key: string, origin = ORIGIN) =>
	new Request(`${ORIGIN}/auth/sign-in`, {
		method: "POST",
		headers: { origin },
		body: new URLSearchParams({ key }),
	})

const sessionCookie = async (env: ReturnType<typeof makeEnv>["env"]): Promise<string> => {
	const response = await worker.fetch(signIn(KEY), env)
	const header = response.headers.get("set-cookie") ?? ""
	return header.split(";")[0] ?? ""
}

const session = (env: ReturnType<typeof makeEnv>["env"], cookie?: string) =>
	worker.fetch(
		new Request(`${ORIGIN}/auth/session`, cookie === undefined ? {} : { headers: { cookie } }),
		env,
	)

afterEach(() => {
	vi.useRealTimers()
})

describe("app worker", () => {
	it("signs in with a session cookie that does not carry the API key", async () => {
		const { env } = makeEnv()
		const response = await worker.fetch(signIn(KEY), env)
		expect(response.status).toBe(204)
		const header = response.headers.get("set-cookie") ?? ""
		expect(header).toMatch(/^__Host-checkfu_session=\d+\.[\w-]{22}\.[\w-]+; Path=\/;/u)
		expect(header).not.toContain(KEY)
		for (const flag of ["HttpOnly", "Secure", "SameSite=Strict"]) {
			expect(header).toContain(flag)
		}
	})

	it("names the key of a sign-in by one value that does not carry the key", async () => {
		const named = async (key: string) => {
			const { env } = makeEnv(key)
			const response = await worker.fetch(signIn(key), env)
			const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? ""
			const checked = await session(env, cookie)
			const value = response.headers.get(DASHBOARD_KEY_HEADER)
			expect(value).toMatch(/^[\w-]{43}$/u)
			expect(checked.headers.get(DASHBOARD_KEY_HEADER)).toBe(value)
			return value
		}
		const first = await named(KEY)
		expect(await named(KEY)).toBe(first)
		expect(await named("sk-other")).not.toBe(first)
		expect((await session(makeEnv().env)).headers.has(DASHBOARD_KEY_HEADER)).toBe(false)
	})

	it("names the workspace of a key that belongs to one, whatever the browser says", async () => {
		const { env } = makeEnv()
		const bound = {
			...env,
			OWNER_API: { dashboardSession: fixtureSessions(KEY, "ws_shop") },
		}
		const named = async (opened: typeof env) => {
			const cookie = `${await sessionCookie(opened)}; checkfu_workspace=ws_alpha`
			return (await session(opened, cookie)).headers.get(DASHBOARD_WORKSPACE_HEADER)
		}
		expect(await named(bound)).toBe("ws_shop")
		expect(await named(env)).toBeNull()
	})

	it("binds independent browser sign-ins even when they occur in the same millisecond", async () => {
		vi.useFakeTimers()
		const { env } = makeEnv()
		const first = await sessionCookie(env)
		const second = await sessionCookie(env)
		expect(first).not.toBe(second)
		expect((await session(env, first)).status).toBe(204)
		expect((await session(env, second)).status).toBe(204)
		const [expiry, binding] = second.split(".")
		const altered = expiry + "." + binding + "." + first.split(".").at(-1)
		expect((await session(env, altered)).status).toBe(401)
	})

	it("refuses a wrong key without a cookie, and any sign-in without a configured key", async () => {
		const wrong = await worker.fetch(signIn("wrong"), makeEnv().env)
		expect(wrong.status).toBe(401)
		expect(wrong.headers.get("set-cookie")).toBeNull()
		const unconfigured = await worker.fetch(signIn(KEY), makeEnv(null).env)
		expect(unconfigured.status).toBe(503)
		expect(unconfigured.headers.get("set-cookie")).toBeNull()
	})

	it("sends the caller's address with a sign-in and answers 429 once the API limits it", async () => {
		const opened: Array<unknown> = []
		const request = signIn(KEY)
		request.headers.set("cf-connecting-ip", "203.0.113.7")
		const response = await worker.fetch(request, {
			...makeEnv().env,
			OWNER_API: {
				dashboardSession: async (command: unknown) => {
					opened.push(command)
					return { type: "limited", retry_after_seconds: 10 }
				},
			},
		})
		expect(response.status).toBe(429)
		expect(response.headers.get("retry-after")).toBe("10")
		expect(response.headers.get("set-cookie")).toBeNull()
		expect(opened).toEqual([{ type: "open", key: KEY, address: "203.0.113.7" }])
	})

	it("refuses a cross-origin sign-in", async () => {
		const { env, seen } = makeEnv()
		const response = await worker.fetch(signIn(KEY, "https://evil.example"), env)
		expect(response.status).toBe(403)
		expect(seen).toHaveLength(0)
	})

	it("supplies a session bearer for a signed-in session and drops caller credentials", async () => {
		const { env, seen } = makeEnv()
		const cookie = await sessionCookie(env)
		await worker.fetch(
			new Request(`${ORIGIN}/v1/agents`, {
				headers: {
					cookie: `other=1; ${cookie}`,
					authorization: "Bearer caller",
					"x-api-key": "caller",
				},
			}),
			env,
		)
		const forwarded = seen[0]
		expect(forwarded?.headers.get("authorization")).toMatch(/^Bearer cfds_/u)
		expect(forwarded?.headers.get("authorization")).not.toContain(KEY)
		expect(forwarded?.headers.get("x-api-key")).toBeNull()
		expect(forwarded?.headers.get("cookie")).toBeNull()
	})

	it("accepts a rotation scope through renewed sign-in only for the original endpoint, deployment and key", async () => {
		const { env, seen } = makeEnv()
		const deployment = { ...env, CHECKFU_PUBLIC_API_URL: "https://api.example" }
		const webhookPath = "/v1/webhooks/whe_fixture"
		const scopeFor = async (cookie: string) =>
			(
				await worker.fetch(
					new Request(`${ORIGIN}${webhookPath}`, {
						headers: { cookie, [DASHBOARD_SCOPE_HEADER]: DASHBOARD_SCOPE_REQUEST },
					}),
					deployment,
				)
			).headers.get(DASHBOARD_SCOPE_HEADER)
		const initialCookie = await sessionCookie(deployment)
		const renewedCookie = await sessionCookie(deployment)
		const scope = await scopeFor(initialCookie)
		if (scope === null) {
			throw new Error("Missing authenticated scope.")
		}
		expect((await session(deployment, renewedCookie)).headers.has(DASHBOARD_SCOPE_HEADER)).toBe(
			false,
		)
		expect(await scopeFor("")).toBeNull()
		expect((await scopeFor(renewedCookie)) === scope).toBe(true)
		const rotate = (cookie: string, path = webhookPath) =>
			new Request(`${ORIGIN}${path}/rotate_secret`, {
				method: "POST",
				headers: {
					origin: ORIGIN,
					cookie,
					"idempotency-key": "rotation",
					[DASHBOARD_SCOPE_HEADER]: scope,
				},
			})
		expect((await worker.fetch(rotate(""), deployment)).status).toBe(401)
		for (const path of [
			`${webhookPath}/rotate_secret`,
			`${webhookPath}/rotate_secret/`,
			"/v1//Webhooks/whe_fixture/Rotate_Secret",
		]) {
			const unscoped = new Request(`${ORIGIN}${path}`, {
				method: "POST",
				headers: { origin: ORIGIN, cookie: renewedCookie },
			})
			expect((await worker.fetch(unscoped, deployment)).status).toBe(409)
		}
		const changedKey = {
			...deployment,
			OWNER_API: { dashboardSession: fixtureSessions("different-owner") },
		}
		const signInResponse = await worker.fetch(signIn("different-owner"), changedKey)
		expect(signInResponse.status).toBe(204)
		const changedCookie = signInResponse.headers.get("set-cookie")?.split(";")[0] ?? ""
		expect((await worker.fetch(rotate(changedCookie), changedKey)).status).toBe(409)
		expect(
			(
				await worker.fetch(rotate(renewedCookie), {
					...deployment,
					CHECKFU_PUBLIC_API_URL: "https://other-api.example",
				})
			).status,
		).toBe(409)
		expect(
			(await worker.fetch(rotate(renewedCookie, "/v1/webhooks/whe_other"), deployment)).status,
		).toBe(409)
		const writes = () => seen.filter(({ method }) => method === "POST")
		expect(writes()).toHaveLength(0)
		const check = (cookie: string) =>
			new Request(`${ORIGIN}${webhookPath}/rotate_secret`, {
				method: "HEAD",
				headers: { cookie, [DASHBOARD_SCOPE_HEADER]: scope },
			})
		expect((await worker.fetch(check(""), deployment)).status).toBe(401)
		expect((await worker.fetch(check(renewedCookie), deployment)).status).toBe(204)
		expect((await worker.fetch(check(changedCookie), changedKey)).status).toBe(409)
		expect(seen.some(({ method }) => method === "HEAD")).toBe(false)
		expect((await worker.fetch(rotate(renewedCookie), deployment)).status).toBe(200)
		expect(writes()).toHaveLength(1)
		expect(writes()[0]?.headers.get("idempotency-key")).toBe("rotation")
		expect(seen.every(({ headers }) => !headers.has(DASHBOARD_SCOPE_HEADER))).toBe(true)
	})

	it.each([
		{ path: "/v1/automations", receiptPath: "/v1/automations/auto_fixture", requiresProof: true },
		{
			path: "/v1/automations/auto_fixture/run",
			receiptPath: "/v1/automations/auto_fixture/runs/1",
			requiresProof: true,
		},
		{
			path: "/v1/automation_runs/arun_fixture/rerun",
			receiptPath: "/v1/automations/auto_fixture/runs/1",
			requiresProof: true,
		},
		{
			method: "DELETE",
			path: "/v1/automation_runs/arun_fixture/delivery",
			receiptPath: "/v1/automation_runs/arun_fixture/delivery",
			requiresProof: true,
		},
		{
			method: "DELETE",
			path: "/v1/automations/auto_fixture/nodes/gate/feedback",
			receiptPath: "/v1/automations/auto_fixture/nodes/gate/calibration",
			requiresProof: true,
		},
		{
			path: "/v1/automations/auto_fixture",
			receiptPath: "/v1/automations/auto_fixture",
			requiresProof: false,
		},
		{ path: "/v1/agents", receiptPath: "/v1/agents/agent_fixture", requiresProof: false },
		{
			path: "/v1/agents/agent_fixture",
			receiptPath: "/v1/agents/agent_fixture",
			requiresProof: false,
		},
	])(
		"checks the owner and deployment before forwarding a scoped write to $path",
		async ({ method = "POST", path, receiptPath, requiresProof }) => {
			const { env, seen } = makeEnv()
			const deployment = { ...env, CHECKFU_PUBLIC_API_URL: "https://api.example" }
			const originalCookie = await sessionCookie(deployment)
			const scopeRequest = (cookie: string) =>
				new Request(`${ORIGIN}/auth/session`, {
					headers: { cookie, [DASHBOARD_SCOPE_HEADER]: DASHBOARD_SCOPE_REQUEST },
				})
			expect((await worker.fetch(scopeRequest(""), deployment)).status).toBe(401)
			expect((await worker.fetch(scopeRequest(originalCookie), env)).status).toBe(503)
			const initial = await worker.fetch(scopeRequest(originalCookie), deployment)
			expect(initial.status).toBe(204)
			const scope = initial.headers.get(DASHBOARD_SCOPE_HEADER)
			if (scope === null) {
				throw new Error("Missing authenticated scope.")
			}
			const renewedCookie = await sessionCookie(deployment)
			const sameOwner = await worker.fetch(scopeRequest(renewedCookie), deployment)
			expect(sameOwner.headers.get(DASHBOARD_SCOPE_HEADER)).toBe(scope)
			const send = (cookie: string, proof?: string) =>
				new Request(`${ORIGIN}${path}`, {
					method,
					headers: {
						origin: ORIGIN,
						cookie,
						"idempotency-key": "fixture-key",
						...(proof === undefined ? {} : { [DASHBOARD_SCOPE_HEADER]: proof }),
					},
				})
			expect((await worker.fetch(send("", scope), deployment)).status).toBe(401)
			if (requiresProof) {
				expect((await worker.fetch(send(renewedCookie), deployment)).status).toBe(409)
			}
			const changedDeployment = {
				...deployment,
				CHECKFU_PUBLIC_API_URL: "https://other-api.example",
			}
			expect((await worker.fetch(send(renewedCookie, scope), changedDeployment)).status).toBe(409)
			const changedOwner = {
				...deployment,
				OWNER_API: { dashboardSession: fixtureSessions("different-owner") },
			}
			const changedSignIn = await worker.fetch(signIn("different-owner"), changedOwner)
			const changedCookie = changedSignIn.headers.get("set-cookie")?.split(";")[0] ?? ""
			expect((await worker.fetch(send(changedCookie, scope), changedOwner)).status).toBe(409)
			expect(seen).toHaveLength(0)
			expect((await worker.fetch(send(renewedCookie, scope), deployment)).status).toBe(200)
			expect(seen).toHaveLength(1)
			expect(seen[0]?.headers.get("idempotency-key")).toBe("fixture-key")
			expect(seen[0]?.headers.has(DASHBOARD_SCOPE_HEADER)).toBe(false)
			const read = (cookie: string) =>
				new Request(`${ORIGIN}${receiptPath}`, {
					headers: { cookie, [DASHBOARD_SCOPE_HEADER]: scope },
				})
			expect((await worker.fetch(read(""), deployment)).status).toBe(401)
			expect((await worker.fetch(read(changedCookie), changedOwner)).status).toBe(409)
			expect((await worker.fetch(read(renewedCookie), changedDeployment)).status).toBe(409)
			expect(seen).toHaveLength(1)
			expect((await worker.fetch(read(renewedCookie), deployment)).status).toBe(200)
			expect(seen[1]?.headers.has(DASHBOARD_SCOPE_HEADER)).toBe(false)
		},
	)

	it("provides the underlying public API URL for a signed-in export", async () => {
		const apiUrl = "https://api.example"
		const { env } = makeEnv()
		const configured = { ...env, CHECKFU_PUBLIC_API_URL: apiUrl }
		const url = `${ORIGIN}/auth/deployment`
		expect((await worker.fetch(new Request(url), configured)).status).toBe(401)
		const cookie = await sessionCookie(env)
		const exported = await worker.fetch(new Request(url, { headers: { cookie } }), configured)
		expect(exported.status).toBe(200)
		expect(exported.headers.get("cache-control")).toBe("no-store")
		expect(await exported.json()).toEqual({ api_url: apiUrl })
		expect((await worker.fetch(new Request(url, { headers: { cookie } }), env)).status).toBe(503)
	})

	it("allows schedule previews only with a signed-in dashboard session", async () => {
		const { env, seen } = makeEnv()
		const url = `${ORIGIN}/dashboard/automation-schedule?${new URLSearchParams({
			expression: "0 9 * * *",
			timezone: "UTC",
		})}`
		const caller = new Request(url, { headers: { authorization: `Bearer ${KEY}` } })
		expect((await worker.fetch(caller, env)).status).toBe(401)

		const cookie = await sessionCookie(env)
		const preview = await worker.fetch(new Request(url, { headers: { cookie } }), env)
		expect(preview.status).toBe(200)
		expect(preview.headers.get("cache-control")).toBe("no-store")
		expect(await preview.json()).toHaveLength(5)
		expect(seen).toEqual([])
	})

	it.each(["HEAD", "POST"])("rejects %s on the schedule preview route", async (method) => {
		const { env, seen } = makeEnv()
		const preview = await worker.fetch(
			new Request(`${ORIGIN}/dashboard/automation-schedule`, {
				method,
				headers: { origin: ORIGIN },
			}),
			env,
		)
		expect(preview.status).toBe(405)
		expect(preview.headers.get("allow")).toBe("GET")
		expect(preview.headers.get("cache-control")).toBe("no-store")
		expect(seen).toEqual([])
	})

	it("forwards no credential without a valid session, whatever the cookie holds", async () => {
		const { env, seen } = makeEnv()
		const valid = await sessionCookie(env)
		const [, token = ""] = valid.split("=")
		const [expires] = token.split(".")
		for (const cookie of [
			undefined,
			`__Host-checkfu_session=${KEY}`,
			`__Host-checkfu_session=${expires}.AAAA`,
			"__Host-checkfu_session=%E0%A4%A",
			"__Host-checkfu_session=1.!!!",
			`checkfu_key=${KEY}`,
		]) {
			const response = await worker.fetch(
				new Request(`${ORIGIN}/v1/agents`, {
					headers: { authorization: `Bearer ${KEY}`, ...(cookie === undefined ? {} : { cookie }) },
				}),
				env,
			)
			expect(response.status).toBe(401)
			expect((await session(env, cookie)).status).toBe(401)
		}
		expect(seen.every((request) => request.headers.get("authorization") === null)).toBe(true)
	})

	it("ends a session when it expires or the key is rotated", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-11-01T00:00:00Z"))
		const { env } = makeEnv()
		const cookie = await sessionCookie(env)
		expect((await session(env, cookie)).status).toBe(204)
		expect((await session(makeEnv("sk-rotated").env, cookie)).status).toBe(401)
		vi.setSystemTime(new Date("2026-11-09T00:00:00Z"))
		expect((await session(env, cookie)).status).toBe(401)
	})

	it("accepts a session only on the dashboard that issued it, even with the same key", async () => {
		const { env } = makeEnv()
		const cookie = await sessionCookie(env)
		expect((await session(env, cookie)).status).toBe(204)
		const elsewhere = await worker.fetch(
			new Request("http://app-1340.localhost:1340/auth/session", { headers: { cookie } }),
			env,
		)
		expect(elsewhere.status).toBe(401)
	})

	it("tells caches not to keep a session check", async () => {
		const { env } = makeEnv()
		const cookie = await sessionCookie(env)
		for (const each of [cookie, "__Host-checkfu_session=stale", undefined]) {
			expect((await session(env, each)).headers.get("cache-control")).toBe("no-store")
		}
	})

	it("refuses a copied cookie immediately after sign-out", async () => {
		const { env } = makeEnv()
		const cookie = await sessionCookie(env)
		expect((await session(env, cookie)).status).toBe(204)
		await worker.fetch(
			new Request(ORIGIN + "/auth/sign-out", {
				method: "POST",
				headers: { origin: ORIGIN, cookie },
			}),
			env,
		)
		expect((await session(env, cookie)).status).toBe(401)
	})
	it("clears the cookie on sign-out", async () => {
		const { env } = makeEnv()
		const response = await worker.fetch(
			new Request(`${ORIGIN}/auth/sign-out`, { method: "POST", headers: { origin: ORIGIN } }),
			env,
		)
		expect(response.headers.get("set-cookie")).toContain("__Host-checkfu_session=; ")
		expect(response.headers.get("set-cookie")).toContain("Max-Age=0")
	})

	it("refuses a cross-origin write through the proxy", async () => {
		const { env, seen } = makeEnv()
		const cookie = await sessionCookie(env)
		const response = await worker.fetch(
			new Request(`${ORIGIN}/v1/agents`, {
				method: "POST",
				headers: { origin: "https://evil.example", cookie },
			}),
			env,
		)
		expect(response.status).toBe(403)
		expect(seen).toHaveLength(0)
	})

	it("sends a change only under the key its page was opened with", async () => {
		const { env, seen } = makeEnv()
		const cookie = await sessionCookie(env)
		const own = (await session(env, cookie)).headers.get(DASHBOARD_KEY_HEADER) ?? ""
		const other = makeEnv("sk-other").env
		const otherSignIn = await worker.fetch(signIn("sk-other"), other)
		const otherKey = otherSignIn.headers.get(DASHBOARD_KEY_HEADER) ?? ""
		expect(otherKey).not.toBe(own)
		const send = (method: string, path: string, key?: string) =>
			worker.fetch(
				new Request(ORIGIN + path, {
					method,
					headers: {
						origin: ORIGIN,
						cookie,
						...(key === undefined ? {} : { [DASHBOARD_KEY_HEADER]: key }),
					},
					...(method === "POST" ? { body: "text" } : {}),
				}),
				env,
			)
		for (const [method, path] of [
			["POST", "/v1/sessions/sesn_1/events"],
			["POST", "/v1/files?filename=a.txt"],
			["PUT", "/v1/inbound_bindings/in_1/signing_secret"],
			["DELETE", "/v1/agents/agent_1"],
			["DELETE", "/auth/sessions/dash_1"],
			["POST", "/connections/start"],
			["POST", "/dashboard/openapi-preview"],
		] as const) {
			const refused = await send(method, path, otherKey)
			expect([path, refused.status]).toEqual([path, 412])
			expect(await refused.json()).toEqual({
				error: { type: DASHBOARD_SCOPE_CHANGED, message: OTHER_KEY },
			})
		}
		expect(seen).toHaveLength(0)
		expect((await send("POST", "/v1/sessions/sesn_1/events", own)).status).toBe(200)
		expect((await send("POST", "/v1/sessions/sesn_1/events")).status).toBe(200)
		expect((await send("GET", "/v1/sessions/sesn_1", otherKey)).status).toBe(200)
		expect(seen).toHaveLength(3)
		expect(seen.some(({ headers }) => headers.has(DASHBOARD_KEY_HEADER))).toBe(false)
		expect((await send("POST", "/auth/sign-out", otherKey)).status).toBe(204)
		expect((await send("POST", "/v1/sessions/sesn_1/events", own)).status).toBe(401)
	})

	it("serves app pages with a policy for its exact inline theme script and same-origin assets", async () => {
		const { env } = makeEnv()
		const response = await worker.fetch(new Request(`${ORIGIN}/sessions/abc`), env)
		expect(await response.text()).toBe("index")
		expect(response.headers.get("x-content-type-options")).toBe("nosniff")
		expect(response.headers.get("x-frame-options")).toBe("DENY")
		expect(response.headers.get("referrer-policy")).toBe("same-origin")
		const policy = response.headers.get("content-security-policy")?.split("; ")
		const hash = createHash("sha256").update(THEME_SCRIPT).digest("base64")
		expect(policy).toEqual(
			expect.arrayContaining([
				"default-src 'self'",
				`script-src 'self' 'sha256-${hash}'`,
				"img-src 'self' data: blob:",
				"frame-ancestors 'none'",
			]),
		)
	})

	it("gives each local instance its own hostname, by port, and never signs in elsewhere", async () => {
		const { env, seen } = makeEnv()
		for (const [from, to] of [
			["http://localhost:1340/sessions?x=1", "http://app-1340.localhost:1340/sessions?x=1"],
			["http://127.0.0.1:1340/", "http://app-1340.localhost:1340/"],
			["http://app.localhost:1341/agents", "http://app-1341.localhost:1341/agents"],
			["http://app-1340.localhost:1341/", "http://app-1341.localhost:1341/"],
		] as const) {
			const moved = await worker.fetch(new Request(from), env)
			expect(moved.status).toBe(307)
			expect(moved.headers.get("location")).toBe(to)
			const origin = new URL(from).origin
			const refused = await worker.fetch(
				new Request(`${origin}/auth/sign-in`, {
					method: "POST",
					headers: { origin },
					body: new URLSearchParams({ key: KEY }),
				}),
				env,
			)
			expect(refused.status).toBe(421)
			expect(refused.headers.get("set-cookie")).toBeNull()
		}
		const home = await worker.fetch(new Request("http://app-1340.localhost:1340/sessions"), env)
		expect(await home.text()).toBe("index")
		expect(seen).toHaveLength(0)
	})

	it("accepts a configured key whose form encoding is three times its length", async () => {
		const longKey = "+".repeat(1500)
		const { env } = makeEnv(longKey)
		const response = await worker.fetch(signIn(longKey), env)
		expect(response.status).toBe(204)
	})

	it("reads at most a small form-encoded body before checking a key", async () => {
		const { env, seen } = makeEnv()
		const post = (body: BodyInit, contentType: string) =>
			worker.fetch(
				new Request(`${ORIGIN}/auth/sign-in`, {
					method: "POST",
					headers: { origin: ORIGIN, "content-type": contentType },
					body,
				}),
				env,
			)
		expect(
			(await post(`key=${"k".repeat(10_000)}`, "application/x-www-form-urlencoded")).status,
		).toBe(413)
		const form = new FormData()
		form.set("key", KEY)
		expect((await post(form, "multipart/form-data; boundary=x")).status).toBe(415)
		expect(seen).toHaveLength(0)
	})
})

it("keeps saved File attachments byte-for-byte behind the dashboard session cookie", async () => {
	const { env } = makeEnv()
	const bytes = new Uint8Array([0, 5, 128, 255, 10])
	const filename = `attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.csv`
	let available = true
	const upstream = vi.fn<typeof fetch>((input, init) => {
		const request = new Request(input, init)
		expect(new URL(request.url).pathname).toBe("/v1/files/file_saved/content")
		expect(request.headers.get("cookie")).toBeNull()
		if (!request.headers.get("authorization")?.startsWith("Bearer cfds_")) {
			return Promise.resolve(new Response(null, { status: 401 }))
		}
		return Promise.resolve(
			available
				? new Response(request.method === "HEAD" ? null : bytes, {
						headers: { "content-disposition": filename, "content-length": String(bytes.length) },
					})
				: new Response(null, { status: 404 }),
		)
	})
	const dashboard = { ...env, API: { fetch: upstream } }
	const url = `${ORIGIN}/v1/files/file_saved/content`
	expect((await worker.fetch(new Request(url), dashboard)).status).toBe(401)
	expect(upstream).toHaveBeenCalledOnce()
	const cookie = await sessionCookie(dashboard)
	const fetchFile = (method: "HEAD" | "GET") =>
		worker.fetch(new Request(url, { method, headers: { cookie } }), dashboard)
	const head = await fetchFile("HEAD")
	expect(head.status).toBe(200)
	expect(head.body).toBeNull()
	expect(head.headers.get("content-disposition")).toBe(filename)
	const file = await fetchFile("GET")
	expect(file.headers.get("content-disposition")).toBe(filename)
	expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes)
	available = false
	expect((await fetchFile("HEAD")).status).toBe(404)
})

it("forwards a valid checkfu_workspace cookie as X-Checkfu-Workspace unless already specified", async () => {
	const { env, seen } = makeEnv()
	const cookie = await sessionCookie(env)
	await worker.fetch(
		new Request(`${ORIGIN}/v1/sessions`, {
			headers: { cookie: `${cookie}; checkfu_workspace=ws_alpha` },
		}),
		env,
	)
	expect(seen[0]?.headers.get("x-checkfu-workspace")).toBe("ws_alpha")
	expect(seen[0]?.headers.get("cookie")).toBeNull()

	await worker.fetch(
		new Request(`${ORIGIN}/v1/sessions`, {
			headers: {
				cookie: `${cookie}; checkfu_workspace=ws_alpha`,
				"x-checkfu-workspace": "ws_beta",
			},
		}),
		env,
	)
	expect(seen[1]?.headers.get("x-checkfu-workspace")).toBe("ws_beta")

	await worker.fetch(
		new Request(`${ORIGIN}/v1/sessions`, {
			headers: { cookie: `${cookie}; checkfu_workspace=bad/value` },
		}),
		env,
	)
	expect(seen[2]?.headers.get("x-checkfu-workspace")).toBeNull()
})

it("releases each session RPC result before handing off a streamed response", async () => {
	const calls = fixtureSessions(KEY)
	const acquired: Array<string> = []
	const released: Array<string> = []
	const { env } = makeEnv()
	const owner = {
		dashboardSession: async (command: Parameters<typeof calls>[0]) => {
			const result = await calls(command)
			if (result === null) {
				return null
			}
			acquired.push(command.type)
			return Object.assign(result, {
				[Symbol.dispose]() {
					released.push(command.type)
				},
			})
		},
	}
	const bindings = { ...env, OWNER_API: owner, API: { fetch: async () => new Response("bytes") } }
	const cookie = await sessionCookie(bindings)
	expect(acquired).toEqual(["open"])
	expect(released).toEqual(acquired)
	for (let attempt = 0; attempt < 2; attempt++) {
		const response = await worker.fetch(
			new Request(ORIGIN + "/v1/files/test/content", { headers: { cookie } }),
			bindings,
		)
		expect(released).toEqual(acquired)
		if (attempt === 0) {
			await response.body?.cancel()
		} else {
			expect(await response.text()).toBe("bytes")
		}
	}
	expect(acquired).toEqual(["open", "inspect", "inspect"])
})
