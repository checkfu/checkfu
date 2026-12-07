import assert from "node:assert/strict"
import { indexedConnectors } from "@checkfu/integrations/index"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const enabled = process.env["VITE_CHECKFU_INDEXED_MCP"] === "true"
const build = process.env["CHECKFU_INDEXED_TEST_BUILD"]

it.skipIf(!required && !chrome)(
	"gates indexed MCP results and prefills a custom Agent server when enabled",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const apiKey = "ck_indexed_mcp_fixture"
		const active = indexedConnectors.filter(({ status }) => status === "active")
		const selected = active.find(
			({ domain, registration }) =>
				registration === "none" && active.filter((entry) => entry.domain === domain).length === 1,
		)
		assert.ok(selected)
		const writes: Array<string> = []
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			if (request.method !== "GET") {
				writes.push(request.url)
			}
			return Response.json({ data: [], next_page: null })
		}
		await withDashboard(
			forward,
			(origin) =>
				withChrome(chrome, async (browser) => {
					const page = connectionControls(browser)
					await browser.send("Page.navigate", { url: origin + "/integrations?view=catalog" })
					await enterDashboardKey(browser, apiKey)
					await page.click("Sign in")
					await page.text("Integration catalog")
					if (!enabled) {
						expect(
							await browser.evaluate<boolean>(
								'document.querySelector("#indexed-mcp-heading") === null',
							),
						).toBe(true)
						return
					}
					await page.text("Indexed MCP servers")
					await page.fill("#integration-search", selected.domain)
					const name = `Use ${selected.name} in a new agent`
					const find = `Array.from(document.querySelectorAll('a[aria-label]')).find(link => link.getAttribute('aria-label') === ${JSON.stringify(name)})`
					await until(
						() => browser.evaluate<boolean>(`Boolean(${find})`),
						"the matching indexed server",
					)
					await page.text("No credential advertised")
					await browser.evaluate(`${find}.click()`)
					await page.text("New agent")
					await until(
						() =>
							browser.evaluate<boolean>(
								`document.querySelector('input[id^=agent-server-][id$=-url]')?.value === ${JSON.stringify(selected.url)}`,
							),
						"the prefilled custom MCP address",
					)
					expect(writes).toEqual([])
				}),
			apiKey,
			undefined,
			build,
		)
	},
)
