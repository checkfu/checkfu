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
	"inserts and runs different step types on named Workflow routes",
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
						dangerouslyAllowBrowser: true,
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
										const control = document.querySelector("#workflow-add-step")
										if (!control) return false
										if (!control.open) control.querySelector("summary").click()
										return control.open
									})()`),
										"opening step insertion",
									)
								const selectStep = (id: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const node = [...document.querySelectorAll('[aria-label="Workflow map"] button')].find(button => button.title === ${JSON.stringify(id)})
											if (!node) return false
											if (node.getAttribute('aria-pressed') === 'true') return true
											node.click()
											return false
										})()`),
										`selecting ${id}`,
									)
								const selected = (id: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
								const map = document.querySelector('[aria-label="Workflow map"]')
								const button = map?.querySelector('button[aria-pressed="true"]')
								if (button?.title !== ${JSON.stringify(id)}) return false
								const card = button.getBoundingClientRect()
								const frame = map.getBoundingClientRect()
								return card.left >= frame.left && card.right <= frame.right &&
									document.activeElement?.matches('[aria-label="Selected workflow node"] h3') === true &&
									document.activeElement.textContent.trim() === ${JSON.stringify(id)}
								})()`),
										`the inserted ${id} step is visible in the map and focused in the editor`,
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
										`[...document.querySelector("#workflow-step-position").options].map(option => option.value)`,
									),
								).toEqual([
									"",
									"entry",
									"route:route:case_1",
									"route:route:else",
									"repeat-limit:route",
								])
								await choose("workflow-step-kind", "choose")
								await choose("workflow-step-position", "route:route:case_1")
								expect(
									await evaluate<boolean>(`(() => {
										const kind = document.querySelector("#workflow-step-kind").getBoundingClientRect()
										const position = document.querySelector("#workflow-step-position").getBoundingClientRect()
										return kind.bottom < position.top && position.width >= 300 && position.right <= innerWidth
									})()`),
									"the step selectors have room for their labels on a phone",
								).toBe(true)
								await click("Insert step")
								await selected("decide_1")
								await fill("#workflow-decide_1-ask", "Which path fits the request?")

								await openInsertion()
								await choose("workflow-step-kind", "score")
								await choose("workflow-step-position", "route:decide_1:accept")
								await click("Insert step")
								await selected("decide_2")
								await fill("#workflow-decide_2-level-1", "Has the supporting evidence")
								expect(
									await evaluate<boolean>(`(() => {
									const editor = document.querySelector('[aria-label="Selected workflow node"]')
									return editor.scrollWidth <= editor.clientWidth + 1
								})()`),
								).toBe(true)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 1440,
									height: 1000,
									deviceScaleFactor: 1,
									mobile: false,
								})
								expect(
									await evaluate<boolean>(`(() => {
									const map = document.querySelector('[aria-label="Workflow map"]')
									return map.querySelectorAll('button').length === 4 && map.scrollWidth <= map.clientWidth + 1
								})()`),
									"four steps fit on desktop when the page has room",
								).toBe(true)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								await selectStep("route")
								await openInsertion()
								await choose("workflow-step-kind", "approve")
								await choose("workflow-step-position", "route:route:else")
								await click("Insert step")
								await selected("approve_1")
								await fill("#workflow-approve_1-message", "Confirm the follow-up request.")
								const map = `document.querySelector('[aria-label="Workflow map"]')`
								const key = async (key: string, windowsVirtualKeyCode: number) => {
									const input = { key, code: key, windowsVirtualKeyCode }
									await send(
										"Input.dispatchKeyEvent",
										key === "Enter"
											? { type: "keyDown", text: "\r", ...input }
											: { type: "rawKeyDown", ...input },
									)
									await send("Input.dispatchKeyEvent", { type: "keyUp", ...input })
								}
								const focusedCard = (id: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const map = ${map};
											const card = document.activeElement;
											if (!map?.contains(card) || card.title !== ${JSON.stringify(id)}) return false;
											const {left, right, top, bottom} = card.getBoundingClientRect();
											const frame = map.getBoundingClientRect();
											return left >= frame.left && right <= frame.right && top >= frame.top && bottom <= frame.bottom;
										})()`),
										`keyboard focus on the visible ${id} step`,
										4000,
									)
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const first = ${map}?.querySelector('button[title="route"]');
										if (!first) return false;
										first.scrollIntoView({block: 'nearest', inline: 'nearest'});
										first.focus({preventScroll: true});
										return document.activeElement === first;
									})()`),
									"focus on the first workflow step before moving with the keyboard",
								)
								await key("ArrowRight", 39)
								await focusedCard("decide_1")
								expect(
									await evaluate<boolean>(
										"document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle === 'solid'",
									),
								).toBe(true)
								await key("ArrowDown", 40)
								await focusedCard("approve_1")
								await key("ArrowUp", 38)
								await focusedCard("decide_1")
								expect(
									await evaluate<string>(
										`${map}.querySelector('button[aria-pressed="true"]').title`,
									),
								).toBe("approve_1")
								await key("Enter", 13)
								await until(
									() =>
										evaluate<boolean>(`${map}.querySelector('button[aria-pressed="true"]').title === 'decide_1' &&
										document.querySelector('[aria-label="Selected workflow node"] h3')?.textContent.trim() === 'decide_1'`),
									"the editor opens the keyboard-selected decision",
								)
								await key("ArrowLeft", 37)
								await focusedCard("route")
								expect(
									await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
								).toBe(true)
								await selectStep("approve_1")

								await openInsertion()
								await choose("workflow-step-kind", "if")
								await choose("workflow-step-position", "route:approve_1:approved")
								await click("Insert step")
								await selected("if_1")

								await selectStep("approve_1")
								await openInsertion()
								await choose("workflow-step-kind", "end")
								expect(
									await evaluate<Array<string>>(
										`[...document.getElementById('workflow-step-position').options].map(option => option.value)`,
									),
								).toEqual(["", "route:approve_1:declined", "route:approve_1:timed_out"])
								await choose("workflow-step-position", "route:approve_1:declined")
								await click("Insert step")
								await selected("end_1")
								await fill("#workflow-end_1-result", "Held for follow-up")
								await selectStep("if_1")
								await choose("workflow-if_1-otherwise", "end_1")

								expect((await client.automations.retrieve(automation.id)).revision).toBe(
									automation.revision,
								)
								await click("Save workflow")
								const saved = await until(async () => {
									const draft = await client.automations.retrieve(automation.id)
									return draft.revision === automation.revision + 1 ? draft : undefined
								}, "the revision with the inserted steps")
								expect(saved.start).toBe("route")
								expect(saved.nodes).toMatchObject({
									route: {
										...nodes.route,
										cases: [{ when: { all: [priority] }, then: "decide_1" }, nodes.route.cases[1]],
										else: "approve_1",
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
									approve_1: {
										type: "approve",
										message: "Confirm the follow-up request.",
										then: { approved: "if_1", declined: "end_1", timed_out: null },
									},
									if_1: {
										type: "if",
										cases: [
											{
												when: {
													all: [{ value: "{{trigger.body.action}}", op: "equals", to: "opened" }],
												},
												then: "complete",
											},
										],
										else: "end_1",
									},
									end_1: { type: "end", result: "Held for follow-up" },
								})
								expect(Object.keys(saved.nodes).sort()).toEqual([
									"approve_1",
									"complete",
									"decide_1",
									"decide_2",
									"end_1",
									"if_1",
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
						for (const [action, resolution, expected, result] of [
							["opened", "approved", ["route", "approve_1", "if_1", "complete"], "Request filed"],
							[
								"updated",
								"approved",
								["route", "approve_1", "if_1", "end_1"],
								"Held for follow-up",
							],
							["opened", "declined", ["route", "approve_1", "end_1"], "Held for follow-up"],
						] as const) {
							const receipt = await client.automations.runWithInput(automation.id, {
								input: { action },
							})
							const pending = await until(async () => {
								const run = await client.automationRuns.retrieve(receipt.id)
								return run.status === "waiting" && run.wait?.kind === "approval" ? run : undefined
							}, `the approval for ${resolution} ${action}`)
							expect(pending.wait).toMatchObject({
								kind: "approval",
								node: "approve_1",
								message: "Confirm the follow-up request.",
							})
							await client.automationRuns.resolveApproval(receipt.id, {
								node: "approve_1",
								resolution,
							})
							const run = await until(async () => {
								const current = await client.automationRuns.retrieve(receipt.id)
								return current.status === "succeeded" ? current : undefined
							}, `the completed path for ${resolution} ${action}`)
							expect(run.steps.map(({ node }) => node)).toEqual(expected)
							expect(run.result).toBe(result)
							expect(modelCalls).toEqual([])
						}
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
