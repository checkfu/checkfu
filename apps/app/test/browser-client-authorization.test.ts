import { enterDashboardKey, withChrome, until } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { createServer } from "node:http"
import { memberKey } from "./helpers/MemberKey.ts"
import assert from "node:assert/strict"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer } from "../../mcp/test/helpers/McpHarness.ts"
const chrome = process.env["CHROME_PATH"]
it.skipIf(!chrome && process.env["CHECKFU_REQUIRE_BROWSER"] !== "1")(
	"approves a CLI callback from a member browser session",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, fetchWeb } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const api = "https://api.test"
					const secret = await memberKey(apiFetch, api)
					let outcome = ""
					const srv = createServer((req, res) => {
						if (req.url?.startsWith("/callback?")) {
							outcome = req.url
						}
						res.end("received")
					})
					await new Promise<void>((resolve, reject) => {
						srv.once("error", reject)
						srv.listen(0, "127.0.0.1", resolve)
					})
					try {
						await withDashboard(
							apiFetch,
							(base) =>
								withChrome(chrome, async (browser) => {
									const { click } = connectionControls(browser)
									await browser.send("Page.navigate", { url: base + "/" })
									await enterDashboardKey(browser, secret)
									await click("Sign in")
									await until(
										() => browser.evaluate("!document.body.innerText.includes('Sign in')"),
										"session",
									)
									const address = srv.address()
									assert.ok(address && typeof address !== "string")
									const params = new URLSearchParams({
										client_id: "checkfu-cli",
										resource: api,
										scope: "api:read api:write",
										redirect_uri: "http://127.0.0.1:" + address.port + "/callback",
										code_challenge: "a".repeat(43),
										code_challenge_method: "S256",
										response_type: "code",
										state: "test",
									})
									await browser.send("Page.navigate", {
										url: base + "/v1/oauth/authorize?" + params,
									})
									await click("Allow")
									await until(
										() =>
											browser.evaluate(
												"document.body.innerText.includes('received')||document.body.innerText.includes('error')",
											),
										"callback",
									)
									expect(await browser.evaluate("document.body.innerText")).toContain("received")
									expect(outcome).toContain("code=")
								}),
							undefined,
							api,
							undefined,
							undefined,
							fetchWeb,
						)
					} finally {
						srv.close()
						srv.closeAllConnections()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
