import { describe, expect, it } from "@effect/vitest"
import { createHash } from "node:crypto"
import { get } from "node:http"
import * as Effect from "effect/Effect"
import { USAGE_EXIT_CODE } from "../src/Errors.ts"
import { COMMAND } from "../src/Invocation.ts"
import { TEST_API_KEY, makeTestServer } from "./helpers/CliHarness.ts"

const API_URL = "https://checkfu.example.workers.dev"
const DASHBOARD = "https://dashboard.example.com"
const CONFIG_FILE = "/config/config.json"
const ACCESS = `cfoa_w_${"a".repeat(43)}`
const REFRESH = `cfrefresh_aw_${"b".repeat(43)}`
const OLD_ACCESS = `cfoa_w_${"c".repeat(43)}`
const OLD_REFRESH = `cfrefresh_aw_${"d".repeat(43)}`
const SIGN_IN_AGAIN = `The dashboard at ${DASHBOARD} refused the browser credential. Sign in again: \`${COMMAND} --base-url ${API_URL} login --browser ${DASHBOARD}\`.`
const ACCESS_MAY_REMAIN =
	"so browser access may still be active. To end it, sign out of the dashboard in the browser that approved it, or end that sign-in on the dashboard's Sign-ins page."
const REVOKE = { path: "/v1/oauth/revoke", form: { client_id: "checkfu-cli", token: OLD_REFRESH } }
const env = { CHECKFU_CONFIG_DIR: "/config" }

const granted = () =>
	Response.json({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 300 })
const refused = () => Response.json({ error: "invalid_grant" }, { status: 400 })
const expiredGrant = () =>
	JSON.stringify({
		url: API_URL,
		api_key: OLD_ACCESS,
		oauth: { issuer: DASHBOARD, refresh: OLD_REFRESH, expires: 1 },
	})

/** Answers the dashboard's OAuth routes and lets the granted token through to the test API. */
const dashboard = (answer: () => Response | Promise<Response>) => {
	const forms: Array<{ readonly path: string; readonly form: Record<string, string> }> = []
	const keys: Array<string | null> = []
	const interceptFetch = async (
		next: (request: Request) => Promise<Response>,
		request: Request,
	): Promise<Response> => {
		const url = new URL(request.url)
		if (url.origin === DASHBOARD) {
			forms.push({
				path: url.pathname,
				form: Object.fromEntries(new URLSearchParams(await request.text())),
			})
			return answer()
		}
		const key = request.headers.get("authorization")
		keys.push(key)
		if (key !== `Bearer ${ACCESS}`) {
			return next(request)
		}
		const headers = new Headers(request.headers)
		headers.set("authorization", `Bearer ${TEST_API_KEY}`)
		return next(new Request(request, { headers }))
	}
	return { forms, keys, interceptFetch }
}

interface VirtualFiles {
	[path: string]: string
}
const virtualFiles = (initial: VirtualFiles = {}): VirtualFiles => ({ ...initial })

/** Resolves once the CLI's callback has answered or dropped the connection. */
const visit = (url: URL) =>
	new Promise<void>((resolve) => {
		get(url, (response) => {
			response.resume()
			response.once("close", resolve)
		}).once("error", () => {
			resolve()
		})
	})

/** Plays the browser: reads the address the CLI prints and calls its local callback. */
const browser = (code: string) => {
	let printed = ""
	let authorize: URL | undefined
	const onStderrChunk = (chunk: string) =>
		Effect.promise(async () => {
			printed += chunk
			const address = printed
				.split("\n")
				.slice(0, -1)
				.find((line) => line.startsWith(`${DASHBOARD}/v1/oauth/authorize?`))
			if (authorize !== undefined || address === undefined) {
				return
			}
			authorize = new URL(address)
			const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "")
			callback.searchParams.set("state", authorize.searchParams.get("state") ?? "")
			callback.searchParams.set("iss", DASHBOARD)
			if (code !== "") {
				callback.searchParams.set("code", code)
			}
			await visit(callback)
		})
	return { onStderrChunk, authorize: () => authorize ?? new URL(DASHBOARD) }
}

describe("checkfu login --browser", () => {
	it.live("signs in through the local callback and saves the grant", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles()
			const { forms, keys, interceptFetch } = dashboard(granted)
			const approval = browser("code_1")

			const result = yield* cli.run(["--base-url", API_URL, "login", "--browser", DASHBOARD], {
				env,
				files,
				interceptFetch,
				onStderrChunk: approval.onStderrChunk,
			})

			expect(result.errorMessage).toBeUndefined()
			expect(result.exitCode, result.stderr).toBe(0)
			const asked = approval.authorize().searchParams
			expect(Object.fromEntries(asked)).toMatchObject({
				client_id: "checkfu-cli",
				response_type: "code",
				resource: API_URL,
				scope: "api:read api:write",
				code_challenge_method: "S256",
			})
			expect(forms).toEqual([
				{
					path: "/v1/oauth/token",
					form: {
						client_id: "checkfu-cli",
						resource: API_URL,
						grant_type: "authorization_code",
						code: "code_1",
						redirect_uri: asked.get("redirect_uri"),
						code_verifier: expect.any(String),
					},
				},
			])
			expect(
				createHash("sha256")
					.update(forms[0]?.form["code_verifier"] ?? "")
					.digest("base64url"),
			).toBe(asked.get("code_challenge"))
			expect(keys).toEqual([null, `Bearer ${ACCESS}`])
			expect(JSON.parse(files[CONFIG_FILE] ?? "")).toEqual({
				url: API_URL,
				api_key: ACCESS,
				oauth: { issuer: DASHBOARD, refresh: REFRESH, expires: expect.any(Number) },
			})
			expect(result.stderr).toContain(`Connected to ${API_URL}`)
			expect(result.stderr).not.toContain(ACCESS)
			expect(result.stderr).not.toContain(REFRESH)
		}),
	)

	it.live("shows the dashboard's refusal and the command that signs in again", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles()
			const { keys, interceptFetch } = dashboard(refused)

			const result = yield* cli.run(["--base-url", API_URL, "login", "--browser", DASHBOARD], {
				env,
				files,
				interceptFetch,
				onStderrChunk: browser("code_1").onStderrChunk,
			})

			expect(result.exitCode).toBe(USAGE_EXIT_CODE)
			expect(result.errorMessage).toContain(SIGN_IN_AGAIN)
			expect(keys).toEqual([])
			expect(files[CONFIG_FILE]).toBeUndefined()
		}),
	)

	it.live("asks the dashboard for nothing when the browser denies access", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles()
			const { forms, interceptFetch } = dashboard(granted)

			const result = yield* cli.run(["--base-url", API_URL, "login", "--browser", DASHBOARD], {
				env,
				files,
				interceptFetch,
				onStderrChunk: browser("").onStderrChunk,
			})

			expect(result.errorMessage).toContain("Browser sign-in was denied.")
			expect(forms).toEqual([])
			expect(files[CONFIG_FILE]).toBeUndefined()
		}),
	)
})

describe("a saved browser grant", () => {
	it.live("is renewed before a command when it has expired", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles({ [CONFIG_FILE]: expiredGrant() })
			const { forms, keys, interceptFetch } = dashboard(granted)

			const result = yield* cli.run(["agents", "list"], { env, files, interceptFetch })

			expect(result.errorMessage).toBeUndefined()
			expect(result.exitCode, result.stderr).toBe(0)
			expect(forms).toEqual([
				{
					path: "/v1/oauth/token",
					form: {
						client_id: "checkfu-cli",
						resource: API_URL,
						grant_type: "refresh_token",
						refresh_token: OLD_REFRESH,
					},
				},
			])
			expect(keys).toContain(`Bearer ${ACCESS}`)
			expect(keys).not.toContain(`Bearer ${OLD_ACCESS}`)
			expect(JSON.parse(files[CONFIG_FILE] ?? "")).toEqual({
				url: API_URL,
				api_key: ACCESS,
				oauth: { issuer: DASHBOARD, refresh: REFRESH, expires: expect.any(Number) },
			})
		}),
	)

	it.live("tells a refused renewal from a dashboard that cannot be reached", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles({ [CONFIG_FILE]: expiredGrant() })

			const turnedDown = dashboard(refused)
			const result = yield* cli.run(["agents", "list"], {
				env,
				files,
				interceptFetch: turnedDown.interceptFetch,
			})
			expect(result.exitCode).toBe(USAGE_EXIT_CODE)
			expect(result.errorMessage).toContain(SIGN_IN_AGAIN)
			expect(turnedDown.keys).toEqual([])

			const offline = dashboard(() => Promise.reject(new TypeError("fetch failed")))
			const unreachable = yield* cli.run(["agents", "list"], {
				env,
				files,
				interceptFetch: offline.interceptFetch,
			})
			expect(unreachable.exitCode).toBe(USAGE_EXIT_CODE)
			expect(unreachable.errorMessage).toContain(
				`Could not reach the dashboard at ${DASHBOARD}. Check your connection and run the command again. If the dashboard moved, run `,
			)
			expect(offline.keys).toEqual([])
			expect(files[CONFIG_FILE]).toBe(expiredGrant())
		}),
	)

	it.live("is revoked at the dashboard when logout removes it", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles({ [CONFIG_FILE]: expiredGrant() })
			const { forms, interceptFetch } = dashboard(() => new Response(null, { status: 200 }))

			const removed = yield* cli.run(["logout"], { env, files, interceptFetch })
			expect(removed.errorMessage).toBeUndefined()
			expect(removed.exitCode, removed.stderr).toBe(0)
			expect(removed.stderr).toContain(`Removed ${CONFIG_FILE}.`)
			expect(forms).toEqual([REVOKE])
			expect(files[CONFIG_FILE]).toBeUndefined()
		}),
	)

	it.live.each([
		{ outcome: "refuses the revoke", answer: refused },
		{ outcome: "cannot be reached", answer: () => Promise.reject(new TypeError("fetch failed")) },
	])("is removed by logout when the dashboard $outcome, with where to end it", ({ answer }) =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles({ [CONFIG_FILE]: expiredGrant() })
			const { forms, interceptFetch } = dashboard(answer)

			const unconfirmed = yield* cli.run(["logout"], { env, files, interceptFetch })
			expect(unconfirmed.exitCode).toBe(USAGE_EXIT_CODE)
			expect(unconfirmed.errorMessage).toContain(
				`Removed ${CONFIG_FILE}, but the dashboard at ${DASHBOARD} did not confirm the revoke, ${ACCESS_MAY_REMAIN}`,
			)
			expect(unconfirmed.stderr).not.toContain(OLD_REFRESH)
			expect(forms).toEqual([REVOKE])
			expect(files[CONFIG_FILE]).toBeUndefined()

			const again = yield* cli.run(["logout"], { env, files, interceptFetch })
			expect(again.exitCode, again.stderr).toBe(0)
			expect(again.stderr).toContain("No saved deployment")
			expect(forms).toEqual([REVOKE])
		}),
	)

	it.live("is reported as possibly active when logout cannot read the saved file", () =>
		Effect.gen(function* () {
			const cli = yield* makeTestServer()
			const files = virtualFiles({ [CONFIG_FILE]: "{" })
			const { forms, interceptFetch } = dashboard(() => new Response(null, { status: 200 }))

			const unread = yield* cli.run(["logout"], { env, files, interceptFetch })
			expect(unread.exitCode).toBe(USAGE_EXIT_CODE)
			expect(unread.errorMessage).toContain(
				`Removed ${CONFIG_FILE}, but it could not be read to tell the dashboard, ${ACCESS_MAY_REMAIN}`,
			)
			expect(forms).toEqual([])
			expect(files[CONFIG_FILE]).toBeUndefined()
		}),
	)
})
