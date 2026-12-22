import { expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import dashboard from "../worker.ts"
import { fixtureApi, dashboardSecret } from "./helpers/DashboardSession.ts"

it("issues Connect links on the public API origin", async () => {
	await Effect.runPromise(
		Effect.gen(function* () {
			const { apiFetch } = yield* makeTestServer.pipe(
				Effect.provideService(IsSupportedAgentModel, () => true),
			)
			yield* Effect.promise(async () => {
				const app = "https://app.example"
				const api = "https://api.example"
				const binding = fixtureApi(TEST_API_KEY, apiFetch)
				const env = {
					CHECKFU_DASHBOARD_SECRET: dashboardSecret,
					CHECKFU_PUBLIC_API_URL: api,
					OWNER_API: binding,
					API: binding,
					ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
				}
				const signed = await dashboard.fetch(
					new Request(app + "/auth/sign-in", {
						method: "POST",
						headers: { origin: app },
						body: new URLSearchParams({ key: TEST_API_KEY }),
					}),
					env,
				)
				const cookie = signed.headers.get("set-cookie")?.split(";")[0] ?? ""
				const request = async (path: string, body?: unknown) => {
					const response = await dashboard.fetch(
						new Request(app + "/v1/" + path, {
							headers: { cookie, origin: app, "content-type": "application/json" },
							...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
						}),
						env,
					)
					const result = await response.json()
					expect(response.status).toBe(201)
					return result as { id: string; url: string }
				}
				const vault = await request("vaults", { display_name: "Keys" })
				const connect = await request("vaults/" + vault.id + "/connect_sessions", {})
				expect(new URL(connect.url).origin).toBe(api)
				expect((await apiFetch(connect.url)).status).toBe(200)
			})
		}).pipe(Effect.scoped),
	)
})
