import github from "@checkfu/integrations/services/github"
import { fakeService } from "@checkfu/integrations/testing"
import { expect, it } from "vitest"
import { startConnectSignIn } from "./ConnectSignInVendor.ts"

const CLIENT = { clientId: "Iv1.workerd", clientSecret: "client-SECRET-workerd-7c1e" }

it(
	"signs an end user in on the connect page and saves the tokens in the link's vault",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const vendor = fakeService(github, { credentials: {}, oauth: { app: CLIENT } })
		const exchanges: Array<{ readonly url: string; readonly accept: string | undefined }> = []
		const stack = await startConnectSignIn(
			"https://github.com",
			(request) => {
				exchanges.push({ url: request.url, accept: request.headers.get("accept") ?? undefined })
				return vendor(request)
			},
			signal,
		)
		const { baseUrl, apiJson, page, transcript } = stack
		try {
			const client = await apiJson<{ readonly redirect_uri: string }>("/v1/oauth_clients", {
				method: "POST",
				body: {
					service: "github",
					client_id: CLIENT.clientId,
					client_secret: CLIENT.clientSecret,
				},
			})
			expect(client.status).toBe(201)
			transcript.push(JSON.stringify(client.body))
			expect(client.body.redirect_uri.slice(0, -64)).toBe(`${baseUrl}/connect/callback/`)
			expect(client.body.redirect_uri.slice(-64)).toMatch(/^[0-9a-f]{64}$/u)
			const vault = await apiJson<{ readonly id: string }>("/v1/vaults", {
				method: "POST",
				body: { display_name: "Workerd end user" },
			})
			const link = await apiJson<{ readonly url: string }>(
				`/v1/vaults/${vault.body.id}/connect_sessions`,
				{ method: "POST", body: { services: ["github"] } },
			)
			const path = new URL(link.body.url).pathname

			const shown = await page(path)
			expect(shown.status).toBe(200)
			expect(shown.body).toContain("Sign in with GitHub")
			expect(shown.body.toLowerCase()).not.toContain("<script")
			expect(shown.csp).toContain("form-action 'self' https://github.com;")

			const started = await page(path, { service: "github", intent: "sign_in" })
			expect(started.status).toBe(303)
			// A development stack is served over plain http, where not every browser keeps a Secure cookie.
			expect(started.cookie).toMatch(
				/^checkfu_connect_[\w-]{43}=[\w-]{43}; Max-Age=600; Path=\/; HttpOnly; SameSite=Lax$/u,
			)
			const authorization = new URL(started.location ?? "")
			expect(authorization.origin).toBe("https://github.com")
			expect(authorization.searchParams.get("redirect_uri")).toBe(client.body.redirect_uri)
			expect(authorization.searchParams.get("code_challenge_method")).toBe("S256")
			const { redirectUrl } = vendor.authorize("app", authorization.searchParams)
			const callback = new URL(redirectUrl ?? "")

			// Another sign-in opened meanwhile leaves this one alone, and only this browser can finish it.
			const beside = await page(path, { service: "github", intent: "sign_in" })
			expect(beside.status).toBe(303)
			const elsewhere = await page(`${callback.pathname}${callback.search}`, undefined, true)
			expect(elsewhere.status).toBe(400)
			expect(elsewhere.body).toContain("Start again from the link.")
			expect(exchanges).toEqual([])

			const done = await page(`${callback.pathname}${callback.search}`)
			expect(done.status, done.body).toBe(200)
			expect(done.body).toContain("GitHub is connected.")
			expect(exchanges).toEqual([
				{ url: "https://github.com/login/oauth/access_token", accept: "application/json" },
			])

			const replayed = await page(`${callback.pathname}${callback.search}`)
			expect(replayed.status).toBe(400)
			expect(exchanges).toHaveLength(1)

			const saved = await apiJson<{
				readonly data: ReadonlyArray<{
					readonly display_name: string
					readonly auth: { readonly type: string }
				}>
			}>(`/v1/vaults/${vault.body.id}/credentials`)
			transcript.push(JSON.stringify(saved.body))
			expect(
				saved.body.data.map(({ display_name, auth }) => ({ display_name, type: auth.type })),
			).toEqual([{ display_name: "GitHub", type: "api_oauth" }])

			const besideQuery = new URL(beside.location ?? "").searchParams
			const second = new URL(vendor.authorize("app", besideQuery).redirectUrl ?? "")
			expect((await page(`${second.pathname}${second.search}`)).status).toBe(200)
			expect(exchanges.splice(1)).toHaveLength(1)

			const forged = new URL(callback)
			forged.searchParams.set("state", `${callback.searchParams.get("state") ?? ""}x`)
			expect((await page(`${forged.pathname}${forged.search}`)).status).toBe(400)

			const other = await apiJson<{ readonly id: string }>("/v1/vaults", {
				method: "POST",
				body: { display_name: "Second end user" },
			})
			const mixed = await apiJson<{ readonly url: string }>(
				`/v1/vaults/${other.body.id}/connect_sessions`,
				{ method: "POST", body: { services: ["github", "asana"] } },
			)
			const mixedPath = new URL(mixed.body.url).pathname
			const asana = await page(`${mixedPath}?service=asana`)
			expect(asana.status).toBe(200)
			expect(asana.body).not.toContain("Sign in with")
			expect(asana.csp).toContain("form-action 'self';")
			expect((await page(mixedPath, { service: "asana", intent: "sign_in" })).status).toBe(404)
			expect((await page(mixedPath, { service: "stripe", intent: "sign_in" })).status).toBe(404)

			const declined = await page(mixedPath, { service: "github", intent: "sign_in" })
			expect(declined.status).toBe(303)
			const declinedState = new URL(declined.location ?? "").searchParams.get("state") ?? ""
			const back = (params: Record<string, string>) =>
				`${callback.pathname}?${new URLSearchParams(params).toString()}`
			const denied = await page(back({ state: declinedState, error: "access_denied" }))
			expect(denied.status).toBe(400)
			expect(denied.body).toContain("did not finish the sign-in")
			expect((await page(back({ state: declinedState, code: "late_code" }))).status).toBe(400)
			expect(exchanges).toHaveLength(1)
			const untouched = await apiJson<{ readonly data: ReadonlyArray<unknown> }>(
				`/v1/vaults/${other.body.id}/credentials`,
			)
			expect(untouched.body.data).toEqual([])
		} finally {
			const text = await stack.stop()
			expect(text).not.toContain(CLIENT.clientSecret)
			expect(text).not.toMatch(/(?:access|refresh)_fixture_\d/u)
		}
	},
)
