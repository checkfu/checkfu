import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"prepares fixed and configured curated MCP addresses without making a connection",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		let writes = 0
		const apiKey = "ck_curated_mcp_browser_fixture"
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			if (request.method !== "GET") {
				writes++
				return new Response(null, { status: 400 })
			}
			return Response.json({ data: [], next_page: null })
		}
		await withDashboard(
			forward,
			(origin) =>
				withChrome(chrome, async (browser) => {
					const page = connectionControls(browser)
					const navigate = (path: string) => browser.send("Page.navigate", { url: origin + path })
					await navigate("/integrations?view=catalog&q=gitlab")
					await enterDashboardKey(browser, apiKey)
					await page.click("Sign in")
					await page.click("Set up GitLab MCP", "a")
					await page.text("GitLab MCP")
					await page.fill("#catalog-mcp-host", "localhost")
					await page.text("Enter an allowed public HTTPS MCP address.")
					expect(
						await browser.evaluate<boolean>(
							"!!document.querySelector('a[href^=\"/agents/new?server=\"]')",
						),
					).toBe(false)
					await page.fill("#catalog-mcp-host", "gitlab.example.org")
					await page.click("Use in new agent", "a")
					await page.text("New agent")
					await until(
						() =>
							browser.evaluate<boolean>(`[...document.querySelectorAll("input")].some(input =>
							input.value === "https://gitlab.example.org/api/v4/mcp")`),
						"the configured MCP address in the agent editor",
					)
					await navigate("/integrations?view=catalog&q=sentry")
					await page.click("Set up Sentry MCP", "a")
					await page.click("Use in new agent", "a")
					await page.text("New agent")
					await until(
						() =>
							browser.evaluate<boolean>(`[...document.querySelectorAll("input")].some(input =>
							input.value === "https://mcp.sentry.dev/mcp")`),
						"the fixed MCP address in the agent editor",
					)
					expect(writes).toBe(0)
				}),
			apiKey,
		)
	},
)
