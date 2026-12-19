import assert from "node:assert/strict"
import * as Effect from "effect/Effect"
import { it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"opens Usage from the sidebar and reads the workspace's totals for a window",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(() =>
						withDashboard(
							apiFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const page = connectionControls(browser)
									await browser.send("Page.navigate", { url: origin + "/sessions" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await page.click("Sign in")
									await page.text("Sessions")
									await page.click("Usage", "a")
									await page.text("Agent time")
									await page.text("No usage in this window.")
									await page.click("Last 30 days")
									await page.text("No model requests in this window.")
								}),
							TEST_API_KEY,
						),
					)
				}),
			),
		)
	},
)
