import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"adds visual filter and map steps and runs the typed workflow without a Session",
	{ timeout: 120_000, tags: ["acceptance"] },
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
							name: "Prepare ready entries",
							start: "route",
							nodes: {
								route: {
									type: "if",
									cases: [
										{
											when: { all: [{ value: "{{trigger.body.skip}}", op: "equals", to: true }] },
											then: null,
										},
									],
									else: "done",
								},
								done: { type: "end", result: "Prepared" },
							},
						})
						const input = {
							entries: [
								{ id: 42, ready: true },
								{ id: 7, ready: false },
							],
						}
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, choose, fill, text } = connectionControls(browser)
								await browser.send("Page.navigate", {
									url: `${origin}/automations/${automation.id}`,
								})
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await fill('textarea[id$="workflow-sample"]', JSON.stringify(input))
								await click("Add step", "summary")
								await choose("workflow-step-kind", "transform")
								await choose("workflow-step-position", "route:route:else")
								await choose("workflow-transform-add-list", "trigger.body.entries")
								await choose("workflow-transform-add-mode", "filter")
								await choose("workflow-transform-add-filter-1-field", "trigger.item.ready")
								await choose("workflow-transform-add-filter-1-operator", "equals")
								await choose("workflow-transform-add-filter-1-type", "boolean")
								await choose("workflow-transform-add-filter-1-to", "true")
								await click("Insert step")
								await choose("workflow-step-kind", "transform")
								await choose("workflow-step-position", "route:transform_1:out")
								await fill(
									'input[id$="workflow-transform-add-items"]',
									"{{nodes.transform_1.output}}",
								)
								await fill('input[id$="workflow-transform-add-map-1-name"]', " Order.ID ")
								await fill('input[id$="workflow-transform-add-map-1-value"]', "{{trigger.item.id}}")
								await click("Insert step")
								await text("No model calls")
								await click("Save workflow")
								await text("Transform items")
							}),
						)
						await expect
							.poll(() => client.automations.retrieve(automation.id))
							.toMatchObject({
								nodes: {
									transform_1: {
										operation: { type: "filter", where: { all: [{ op: "equals", to: true }] } },
										then: { out: "transform_2" },
									},
									transform_2: {
										operation: { type: "map", fields: { " Order.ID ": "{{trigger.item.id}}" } },
									},
								},
							})
						const queued = await client.automations.runWithInput(automation.id, { input })
						await expect
							.poll(() => client.automationRuns.retrieve(queued.id))
							.toMatchObject({
								status: "succeeded",
								session_id: null,
								steps: [
									{ node: "route", exit: "else" },
									{ node: "transform_1", exit: "out", output: [input.entries[0]] },
									{ node: "transform_2", exit: "out", output: [{ " Order.ID ": 42 }] },
									{ node: "done" },
								],
							})
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
