import { memberKey } from "./helpers/MemberKey.ts"
import type { JsonObject } from "effect/Schema"
import { createHash } from "node:crypto"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { currentDashboardBinding, makeTestServer } from "../../mcp/test/helpers/McpHarness.ts"
import { dashboardSecret } from "./helpers/DashboardSession.ts"
import worker from "../worker.ts"

it("authorizes a member client, rotates refresh tokens and revokes access through the MCP gateway", async () => {
	await Effect.runPromise(
		Effect.gen(function* () {
			const { apiFetch, fetchWeb } = yield* makeTestServer
			yield* Effect.promise(async () => {
				const origin = "https://app.test"
				const resource = origin + "/mcp"
				const api = "https://api.test"
				const env = {
					API: { fetch: apiFetch },
					MCP: { fetch: fetchWeb },
					ASSETS: { fetch: apiFetch },
					OWNER_API: { dashboardSession: currentDashboardBinding() },
					CHECKFU_PUBLIC_API_URL: api,
					CHECKFU_DASHBOARD_SECRET: dashboardSecret,
				}
				const serve = (path: string, init?: RequestInit) =>
					worker.fetch(new Request(origin + path, init), env)
				const secret = await memberKey(apiFetch, api)
				const sign = await serve("/auth/sign-in", {
					method: "POST",
					headers: { origin },
					body: new URLSearchParams({ key: secret }),
				})
				const cookie = sign.headers.get("set-cookie")?.split(";")[0] ?? ""
				expect(sign.status).toBe(204)
				const challenge = await serve("/mcp")
				expect(challenge.status).toBe(401)
				expect(challenge.headers.get("www-authenticate")).toContain("oauth-protected-resource/mcp")
				expect(
					await (await serve("/.well-known/oauth-protected-resource/mcp")).json(),
				).toMatchObject({ resource, authorization_servers: [origin] })
				const register = (address: string) =>
					serve("/v1/oauth/register", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ redirect_uris: [address], token_endpoint_auth_method: "none" }),
					})
				expect((await register("https://example.com/redirect")).status).toBe(400)
				const redirect_uri = "http://127.0.0.1:49152/callback"
				const { client_id } = (await (await register(redirect_uri)).json()) as { client_id: string }
				const code_verifier = "a".repeat(60)
				const fields = {
					resource,
					client_id,
					redirect_uri,
					state: "test",
					response_type: "code",
					code_challenge_method: "S256",
					code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
					scope: "mcp:read",
				}
				const path = "/v1/oauth/authorize?" + new URLSearchParams(fields)
				const page = await (await serve(path, { headers: { cookie } })).text()
				const ticket = /name="ticket" value="([^"]+)"/u.exec(page)?.[1] ?? ""
				expect(ticket).toHaveLength(43)
				const approve = (url: string, from = origin) =>
					serve(url, {
						method: "POST",
						headers: { origin: from, cookie },
						body: new URLSearchParams({ ticket, choice: "allow" }),
					})
				expect((await approve(path, "https://other.test")).status).toBe(400)
				expect((await approve(path.replace("callback", "other"))).status).toBe(400)
				const approved = await approve(path)
				expect(approved.status).toBe(303)
				const redirected = new URL(approved.headers.get("location") ?? "")
				expect(redirected.searchParams.get("state")).toBe("test")
				const code = redirected.searchParams.get("code") ?? ""
				const redeem = (params: Record<string, string>) =>
					serve("/v1/oauth/token", {
						method: "POST",
						body: new URLSearchParams({ client_id, resource, ...params }),
					})
				const exchange = { grant_type: "authorization_code", code, code_verifier, redirect_uri }
				expect((await redeem({ ...exchange, code_verifier: "b".repeat(60) })).status).toBe(400)
				expect((await redeem({ ...exchange, resource: api })).status).toBe(400)
				const first = await redeem(exchange)
				expect(first.status).toBe(200)
				const tokens = (await first.json()) as { access_token: string; refresh_token: string }
				const call = (token: string, method: string, params: JsonObject = {}) =>
					serve("/mcp", {
						method: "POST",
						headers: {
							authorization: "Bearer " + token,
							accept: "application/json, text/event-stream",
							"content-type": "application/json",
							"mcp-protocol-version": "2025-11-25",
						},
						body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
					})
				expect(
					(
						await apiFetch(api + "/v1/auth/verify", {
							headers: { authorization: "Bearer " + tokens.access_token },
						})
					).status,
				).toBe(401)
				expect(await (await call(tokens.access_token, "tools/list")).text()).toContain(
					"execute_read",
				)
				expect(
					await (
						await call(tokens.access_token, "tools/call", { name: "execute_write", arguments: {} })
					).text(),
				).toContain("mcp:write")
				const next = await redeem({
					grant_type: "refresh_token",
					refresh_token: tokens.refresh_token,
				})
				expect(next.status).toBe(200)
				const refreshed = (await next.json()) as typeof tokens
				expect(
					await (
						await call(refreshed.access_token, "tools/call", {
							name: "execute_read",
							arguments: { calls: [{ method: "GET", path: "/v1/agents" }] },
						})
					).text(),
				).toContain('"status":200')
				expect(
					(
						await serve("/v1/oauth/revoke", {
							method: "POST",
							body: new URLSearchParams({ token: refreshed.refresh_token }),
						})
					).status,
				).toBe(200)
				expect((await call(tokens.access_token, "tools/list")).status).toBe(401)
				expect((await call(refreshed.access_token, "tools/list")).status).toBe(401)
			})
		}).pipe(Effect.scoped),
	)
}, 30_000)
