import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"restores a published version in Chrome and publishes it as a new revision",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const first = {
							name: "First inventory workflow",
							start: "done",
							nodes: { done: { type: "end", result: "Originally ready" } },
						} as const
						const automation = await client.automations.create(first)
						const second = await client.automations.update(automation.id, {
							name: "Current inventory workflow",
							start: "done",
							nodes: { done: { type: "end", result: "Latest response" } },
						})
						expect(second.revision).toBe(2)
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, text } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Version history")
								await click("View version")
								await text("First inventory workflow · Revision 1")
								await click("Restore as draft")
								await text("Use revision 1 for a new draft based on revision 2.")
								await click("Create draft")
								await text("Restored to Draft workflow.")
								expect(await client.automations.retrieve(automation.id)).toMatchObject({
									name: second.name,
									revision: 2,
								})
								await click("Open draft", "a")
								await text("Restored from version 1. Based on version 2.")
								await click("Publish draft")
								await text("Published version 3.")
							}),
						)
						expect(await client.automations.retrieve(automation.id)).toMatchObject({
							...first,
							revision: 3,
							run_count: 0,
						})
						expect(await client.automations.retrieveVersion(automation.id, 2)).toMatchObject({
							name: second.name,
							nodes: { done: { result: "Latest response" } },
						})
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
