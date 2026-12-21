import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	makeTestServer,
	TEST_API_KEY,
	WorkflowHttpInTest,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"edits ordered Workflow conditions in Chrome and runs the saved routes",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const client = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const agent = await client.agents.create({ name: "Reviewer", model: "fixture" })
						const environment = await client.environments.create({ name: "Workspace" })
						const category = {
							value: "{{trigger.body.kind}}",
							op: "equals",
							to: "feature",
						} as const
						const points = { value: "{{trigger.body.points}}", op: "gte", to: 5 } as const
						const force = { value: "{{trigger.body.force}}", op: "equals", to: true } as const
						const bug = { value: "{{trigger.body.kind}}", op: "equals", to: "bug" } as const
						const nodes = {
							route: {
								type: "if",
								cases: [
									{ when: { all: [category, points] }, then: "route" },
									{ when: { any: [bug, force] }, then: "review" },
								],
								else: "done",
								repeat: { exit: "case_1", max_attempts: 2, exhausted: "priority" },
							},
							priority: { type: "end", result: "Priority request" },
							review: { type: "end", result: "Review needed" },
							done: { type: "end", result: "No action" },
						} as const satisfies Record<string, AutomationNode>
						const automation = await client.automations.create({
							name: "Route an incoming request",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Route this request." }] },
							],
							start: "route",
							nodes,
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const click = (name: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
											if (button.disabled || !button.getClientRects().length ||
												(button.getAttribute("aria-label") ?? button.textContent.trim()) !== ${JSON.stringify(name)}) return false
											button.click()
											return true
										})`),
										name,
									)
								const setNumber = async (label: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const input = [...document.querySelectorAll('[aria-label="Branch 1"] label')]
												.filter(label => label.textContent.trim() === ${JSON.stringify(label)})
												.map(label => label.control)
												.find(input => input?.type === "number")
											if (!input || input.disabled) return false
											input.focus()
											input.select()
											return document.activeElement === input
										})()`),
										"the numeric comparison in the first branch",
									)
									await send("Input.insertText", { text: value })
								}
								const focused = (selector: string, label: string) =>
									until(
										() =>
											evaluate<boolean>(`document.activeElement?.matches(${JSON.stringify(selector)}) === true &&
											document.activeElement.textContent.trim() === ${JSON.stringify(label)}`),
										`focus on ${label}`,
									)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit workflow")
								await setNumber("Value", "8")
								expect(
									await evaluate<boolean>(`(() => {
											const editor = document.querySelector('[aria-label="Selected workflow node"]')
											return editor.scrollWidth <= editor.clientWidth + 1
										})()`),
								).toBe(true)
								await click("Add comparison to branch 1")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches('[aria-label="Branch 1"] [aria-label="Comparison 3"] input[id$="-value"]') === true`,
										),
									"focus on the new comparison field",
								)
								await click("Remove comparison 3 from branch 1")
								await click("Add branch")
								await focused('[aria-label="Branch 3"] h4', "Branch 3")
								await click("Remove branch 3")
								await focused('[aria-label="Branch 2"] h4', "Branch 2")
								await click("Move branch 2 up")
								await focused('[aria-label="Branch 1"] h4', "Branch 1")
								await click("Save workflow")
								const saved = await until(async () => {
									const current = await client.automations.retrieve(automation.id)
									return current.revision > automation.revision ? current : undefined
								}, "the new Workflow revision")
								expect(saved.revision).toBe(automation.revision + 1)
								expect(saved.nodes).toEqual({
									...nodes,
									route: {
										...nodes.route,
										repeat: { ...nodes.route.repeat, exit: "case_2" },
										cases: [
											nodes.route.cases[1],
											{ when: { all: [category, { ...points, to: 8 }] }, then: "route" },
										],
									},
								})
							}),
						)
						const scenarios = [
							[{ kind: "feature", points: 8, force: true }, "Review needed", "case_1"],
							[{ kind: "feature", points: 8 }, "Priority request", "case_2"],
							[{ kind: "feature", points: 7 }, "No action", "else"],
							[{ kind: "bug", points: 0 }, "Review needed", "case_1"],
						] as const
						for (const [input, result, exit] of scenarios) {
							const queued = await client.automations.runWithInput(automation.id, { input })
							const run = await until(
								async () => {
									const current = await client.automationRuns.retrieve(queued.id)
									return current.status === "succeeded" ? current : undefined
								},
								`the saved route for ${JSON.stringify(input)}`,
							)
							expect(run.result).toBe(result)
							expect(run.steps[0]).toMatchObject({ node: "route", exit })
							if (exit === "case_2") {
								expect(run.steps.slice(0, 2).map(({ node, exit }) => ({ node, exit }))).toEqual([
									{ node: "route", exit: "case_2" },
									{ node: "route", exit: "case_2" },
								])
							}
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"routes a workflow using a recorded service field selected in Chrome",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const reads: Array<string> = []
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(WorkflowHttpInTest, {
							send: ({ request }) =>
								Effect.sync(() => {
									const reported = new URL(request.url).searchParams.get("reported") ?? ""
									reads.push(reported)
									return { output: { status: 200, body: { paid: reported === "false" } } }
								}),
						}),
					)
					yield* Effect.promise(async () => {
						const sdk = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const automation = await sdk.automations.create({
								name: "Verify payment with the order service",
								start: "read",
								nodes: {
									read: {
										type: "http",
										method: "GET",
										url: "https://orders.example.com/payment?reported={{trigger.body.paid}}",
										then: { out: "route", error: null },
									},
									route: {
										type: "if",
										cases: [
											{
												when: { all: [{ value: "{{trigger.body.paid}}", op: "equals", to: true }] },
												then: "paid",
											},
										],
										else: "review",
									},
									paid: { type: "end", result: "Payment confirmed" },
									review: { type: "end", result: "Review payment" },
								},
							})
							const run = async (paid: boolean, result: string, exit: string) => {
								const receipt = await sdk.automations.runWithInput(automation.id, {
									input: { paid },
								})
								await expect
									.poll(() => sdk.automationRuns.retrieve(receipt.id))
									.toMatchObject({
										status: "succeeded",
										result,
										session_id: null,
										steps: [{ node: "read" }, { node: "route", exit }, { type: "end" }],
									})
								return receipt.id
							}
							const first = await run(true, "Payment confirmed", "case_1")
							await sdk.automations.updateSample(automation.id, { revision: 0, run_id: first })
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { click, choose } = connectionControls(browser)
									await browser.send("Page.navigate", {
										url: `${origin}/automations/${automation.id}`,
									})
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Edit workflow")
									await click("Load pinned input")
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
											const card = document.querySelector('button[title="route"][aria-pressed]');
											if (!card) return false;
											card.click(); return true;
										})()`),
										"the condition card",
									)
									await choose("workflow-run-step-sample", "1")
									await choose(
										"workflow-route-branch-1-comparison-1-field",
										"nodes.read.output.body.paid",
									)
									expect(
										await browser.evaluate<string>(
											`document.querySelector('#workflow-route-branch-1-comparison-1-field option[value="nodes.read.output.body.paid"]')?.textContent`,
										),
									).toBe("nodes.read.output.body.paid · boolean")
									await click("Save workflow")
									await expect
										.poll(() => sdk.automations.retrieve(automation.id))
										.toMatchObject({
											revision: 2,
											nodes: {
												route: {
													cases: [
														{
															when: {
																all: [
																	{
																		value: "{{nodes.read.output.body.paid}}",
																		op: "equals",
																		to: true,
																	},
																],
															},
															then: "paid",
														},
													],
												},
											},
										})
								}),
							)
							await run(true, "Review payment", "else")
							await run(false, "Payment confirmed", "case_1")
							expect(reads).toEqual(["true", "true", "false"])
						} finally {
							await sdk.close()
						}
					})
				}),
			),
		)
	},
)
