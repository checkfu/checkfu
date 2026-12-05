import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	JudgmentNetworkInTest,
	makeTestServer,
	TEST_API_KEY,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"inserts new choice and scoring decisions on named Workflow routes",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const modelCalls: Array<string> = []
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
					Effect.provideService(JudgmentNetworkInTest, async (url, init) => {
						const { state, questions } = (await new Request(url, init).json()) as {
							state: string
							questions: { answer: { type: string } }
						}
						const input = JSON.parse(state) as { review?: boolean }
						const type = questions.answer.type
						modelCalls.push(type)
						const answer =
							type === "choice"
								? {
										type,
										probabilities:
											input.review === true ? { accept: 0, review: 1 } : { accept: 1, review: 0 },
									}
								: { type: "score", probabilities: { "0": 0, "1": 1 } }
						return Response.json({ answers: { answer }, usage: { input_tokens: 8 } })
					}),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await client.agents.create({ name: "Request reviewer", model: "fixture" })
						const environment = await client.environments.create({ name: "Review room" })
						const priority = { value: "{{trigger.body.priority}}", op: "equals", to: true } as const
						const repeat = { value: "{{trigger.body.repeat}}", op: "equals", to: true } as const
						const nodes = {
							route: {
								type: "if",
								cases: [
									{ when: { all: [priority] }, then: "complete" },
									{ when: { all: [repeat] }, then: "route" },
								],
								else: "complete",
								repeat: { exit: "case_2", max_attempts: 2, exhausted: "complete" },
							},
							complete: { type: "end", result: "Request filed" },
						} as const satisfies Record<string, AutomationNode>
						const automation = await client.automations.create({
							name: "File incoming requests",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "File the request." }] },
							],
							start: "route",
							nodes,
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, choose, fill } = connectionControls(browser)
								const openInsertion = () =>
									until(
										() =>
											evaluate<boolean>(`(() => {
										const control = document.querySelector("#workflow-add-decision")
										if (!control) return false
										if (!control.open) control.querySelector("summary").click()
										return control.open
									})()`),
										"opening decision insertion",
									)
								const selected = (id: string) =>
									until(
										() =>
											evaluate<boolean>(`document.activeElement?.matches('[aria-label="Selected workflow node"] h3') === true &&
										document.activeElement.textContent.trim() === ${JSON.stringify(id)} &&
										[...document.querySelectorAll('[aria-label="Workflow map"] button')].some(button =>
											button.title === ${JSON.stringify(id)} && button.getAttribute("aria-pressed") === "true")
									`),
										`selection and focus on the inserted ${id} step`,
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

								await openInsertion()
								expect(
									await evaluate<Array<string>>(
										`[...document.querySelector("#workflow-decision-position").options].map(option => option.value)`,
									),
								).toEqual([
									"",
									"entry",
									"route:route:case_1",
									"route:route:else",
									"repeat-limit:route",
								])
								await choose("workflow-decision-kind", "choose")
								await choose("workflow-decision-position", "route:route:case_1")
								expect(
									await evaluate<boolean>(`(() => {
										const kind = document.querySelector("#workflow-decision-kind").getBoundingClientRect()
										const position = document.querySelector("#workflow-decision-position").getBoundingClientRect()
										return kind.bottom < position.top && position.width >= 300 && position.right <= innerWidth
									})()`),
									"the two decision selectors have room for their labels on a phone",
								).toBe(true)
								await click("Insert decision")
								await selected("decide_1")
								await fill("#workflow-decide_1-ask", "Which path fits the request?")

								await openInsertion()
								await choose("workflow-decision-kind", "score")
								await choose("workflow-decision-position", "route:decide_1:accept")
								await click("Insert decision")
								await selected("decide_2")
								await fill("#workflow-decide_2-level-1", "Has the supporting evidence")
								expect(
									await evaluate<boolean>(`(() => {
									const editor = document.querySelector('[aria-label="Selected workflow node"]')
									return editor.scrollWidth <= editor.clientWidth + 1
								})()`),
								).toBe(true)
								expect((await client.automations.retrieve(automation.id)).revision).toBe(
									automation.revision,
								)
								await click("Save workflow")
								const saved = await until(async () => {
									const draft = await client.automations.retrieve(automation.id)
									return draft.revision === automation.revision + 1 ? draft : undefined
								}, "the revision with both inserted steps")
								expect(saved.start).toBe("route")
								expect(saved.nodes).toMatchObject({
									route: {
										...nodes.route,
										cases: [{ when: { all: [priority] }, then: "decide_1" }, nodes.route.cases[1]],
									},
									complete: nodes.complete,
									decide_1: {
										type: "decide",
										input: "{{trigger.body}}",
										question: { type: "choose", ask: "Which path fits the request?" },
										then: { accept: "decide_2", review: "complete", unsure: "complete" },
									},
									decide_2: {
										type: "decide",
										input: "{{trigger.body}}",
										question: { type: "score", pass_at: 1 },
										then: { pass: "complete", fail: "complete", unsure: "complete" },
									},
								})
								expect(Object.keys(saved.nodes).sort()).toEqual([
									"complete",
									"decide_1",
									"decide_2",
									"route",
								])
								expect(saved.nodes.decide_2).toMatchObject({
									question: {
										levels: ["Missing required information", "Has the supporting evidence"],
									},
								})
							}),
						)
						for (const [input, expected, calls] of [
							[
								{ priority: true },
								["route", "decide_1", "decide_2", "complete"],
								["choice", "score"],
							],
							[{ priority: true, review: true }, ["route", "decide_1", "complete"], ["choice"]],
							[{ priority: false }, ["route", "complete"], []],
							[{ repeat: true }, ["route", "route", "complete"], []],
						] as const) {
							modelCalls.length = 0
							const queued = await client.automations.runWithInput(automation.id, { input })
							const run = await until(
								async () => {
									const current = await client.automationRuns.retrieve(queued.id)
									return current.status === "succeeded" ? current : undefined
								},
								`the saved routes for ${JSON.stringify(input)}`,
							)
							expect(run.result).toBe("Request filed")
							expect(run.steps.map((step) => step.node)).toEqual(expected)
							expect(modelCalls).toEqual(calls)
						}
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
