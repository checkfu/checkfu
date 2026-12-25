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
	"keeps Run history compact and copies the exact multiline result from the saved Run",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const agent = await owner.agents.create({
							name: "Catalog reviewer",
							model: "gpt-4o-mini",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const automation = await owner.automations.create({
							name: "Compile the reading room report",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Compile the report." }] },
							],
							start: "finish",
							nodes: { finish: { type: "end", result: "{{trigger.body.report}}" } },
						})
						const short = "Brief report complete"
						const report =
							"Report\n  ready: 27\n  queued: 4\n\nArchive reference\n  " +
							"libraryref".repeat(50) +
							"\n"
						await owner.automations.runWithInput(automation.id, { input: { report: short } })
						const response = await owner.automations.runWithInput(automation.id, {
							input: { report },
						})
						const saved = await until(async () => {
							const run = await owner.automationRuns.retrieve(response.id)
							return run.status === "succeeded" ? run : null
						}, "the persisted workflow result")
						expect(saved.result).toBe(report)
						const check = await owner.automations.create({
							name: "Check the reading room",
							start: "finish",
							nodes: { finish: { type: "end", result: "Room checked" } },
						})
						const { id: checkId } = await owner.automations.run(check.id)
						const checked = await until(async () => {
							const run = await owner.automationRuns.retrieve(checkId)
							return run.status === "succeeded" ? run : null
						}, "the run without an input")

						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, text } = connectionControls(browser)
								const path = `/automations/${automation.id}`
								await send("Emulation.setDeviceMetricsOverride", {
									width: 1440,
									height: 900,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + path })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await text(short)
								const details = `Array.from(document.querySelectorAll('[aria-label="Runs"] tbody tr')).map(row => row.cells[3]?.querySelector('span'))`
								expect(
									await evaluate(`(() => {
						const [longPreview, shortPreview] = ${details};
						return {
							longClipped: longPreview.scrollWidth > longPreview.clientWidth && getComputedStyle(longPreview).textOverflow === 'ellipsis',
							shortFits: shortPreview.scrollWidth === shortPreview.clientWidth,
						};
					})()`),
								).toEqual({ longClipped: true, shortFits: true })
								await click(`#${saved.run}`, "a")
								await text(`Run #${saved.run}`)
								expect(await evaluate<string>("location.pathname")).toBe(
									`${path}/runs/${saved.run}`,
								)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const result = `document.querySelector('section[aria-label="Result"] p')`
								await until(
									() => evaluate<boolean>(`Boolean(${result})`),
									"the saved run result panel",
								)
								expect(
									await evaluate(`(() => {
						const output = ${result};
						return {
							text: output.textContent,
							preservesSpacing: getComputedStyle(output).whiteSpace === 'pre-wrap',
							fits: output.scrollWidth === output.clientWidth && output.getBoundingClientRect().right <= document.documentElement.clientWidth,
						};
					})()`),
								).toEqual({ text: saved.result, preservesSpacing: true, fits: true })
								await send("Page.bringToFront")
								await send("Browser.grantPermissions", {
									origin,
									permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
								})
								await click("Copy result")
								await until(
									() =>
										evaluate<boolean>(
											`navigator.clipboard.readText().then(text => text === ${JSON.stringify(report)})`,
										),
									"the exact saved result copied to the clipboard",
								)
								await send("Page.navigate", {
									url: `${origin}/automations/${check.id}/runs/${checked.run}`,
								})
								await text("Room checked")
								await click("Delivery input", "summary")
								await text("No stored delivery.")
								await click("Delete stored outputs")
								await text("Delete this run’s input, step outputs, result,")
								await click("Delete outputs")
								await text("Stored outputs deleted.")
								await until(
									() => evaluate<boolean>(`!${result}`),
									"the deleted result to leave the page",
								)
							}),
						)
					})
				}),
			),
		)
	},
)
