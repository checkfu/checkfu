import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"reopens and loads a sample pinned from a past workflow delivery",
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
						const automation = await client.automations.create({
							name: "Route an order",
							start: "done",
							nodes: { done: { type: "end", result: "{{trigger.body.order.id}}" } },
						})
						const input = { order: { id: 42, queued: false, labels: ["new"] } }
						const first = await client.automations.runWithInput(automation.id, { input })
						await expect
							.poll(() => client.automationRuns.retrieve(first.id))
							.toMatchObject({
								status: "succeeded",
								result: "42",
							})
						const sampleReads: Array<number> = []
						const dashboardFetch: typeof fetch = async (request, init) => {
							const response = await apiFetch(request, init)
							const url =
								typeof request === "object" && "url" in request ? request.url : String(request)
							if (new URL(url).pathname === `/v1/automations/${automation.id}/sample`) {
								sampleReads.push(response.status)
							}
							return response
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const page = connectionControls(browser)
								const url = `${origin}/automations/${automation.id}`
								const loadedSample = () =>
									until(
										() =>
											browser.evaluate<string>(
												`(() => { const field = document.querySelector('textarea[id$="workflow-sample"]'); return field?.value?.includes('"order"') ? field.value : undefined; })()`,
											),
										"loading typed values from the retained delivery",
									)
								await browser.send("Page.navigate", { url })
								await enterDashboardKey(browser, TEST_API_KEY)
								await page.click("Sign in")
								await page.click("Edit workflow")
								await page.choose("workflow-past-delivery", first.id)
								expect(JSON.parse(await loadedSample())).toEqual(input)
								await expect.poll(() => sampleReads).toContain(200)
								await page.click("Pin this run's input")
								await page.text("Pinned input from run #1")
								expect(await client.automations.retrieveSample(automation.id)).toMatchObject({
									revision: 1,
									sample: { run_id: first.id, delivery: { body: input } },
								})
								await browser.send("Page.navigate", { url })
								await page.click("Edit workflow")
								await page.click("Load pinned input")
								expect(JSON.parse(await loadedSample())).toEqual(input)
								await page.click("Unpin input")
								await until(
									() =>
										browser.evaluate<boolean>(
											`![...document.querySelectorAll("button")].some(button => button.textContent.trim() === "Unpin input")`,
										),
									"the page without a pinned input",
								)
								expect(await client.automations.retrieveSample(automation.id)).toMatchObject({
									revision: 2,
									sample: null,
								})
							}),
						)
						expect((await client.automations.retrieve(automation.id)).revision).toBe(
							automation.revision,
						)
						expect((await client.automations.runs.list(automation.id)).data).toMatchObject([
							{ id: first.id },
						])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
