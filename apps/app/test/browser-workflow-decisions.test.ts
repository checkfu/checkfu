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
	"edits all three Workflow decision types on the map and runs the saved paths",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const decisions: Array<{
					state: string
					questions: { answer: { type: string; criteria?: unknown } }
				}> = []
				const choices = new Map([
					["seed", { assess: 1, archive: 0, defer: 0 }],
					["borderline", { assess: 0.86, triage: 0.14, defer: 0 }],
					["already_handled", { assess: 0, triage: 1, defer: 0 }],
					["await_details", { assess: 0, triage: 0, defer: 1 }],
				])
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
					Effect.provideService(JudgmentNetworkInTest, async (url, init) => {
						const call = (await new Request(url, init).json()) as (typeof decisions)[number]
						decisions.push(call)
						const type = call.questions.answer.type
						const answer =
							type === "choice"
								? {
										type,
										probabilities: choices.get(call.state) ?? { assess: 1, triage: 0, defer: 0 },
									}
								: type === "score"
									? {
											type,
											probabilities:
												call.state === "partial"
													? { "0": 0, "1": 1, "2": 0 }
													: { "0": 0, "1": 0, "2": 1 },
										}
									: { type: "noul", noul: 1 }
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
						const input = "{{trigger.body.note}}"
						const nodes = {
							classify: {
								type: "decide",
								input,
								question: {
									type: "choose",
									ask: "Which queue should receive this request?",
									options: { assess: "Assess", archive: "Archive", defer: "Wait for details" },
								},
								then: {
									assess: "score",
									archive: "archived",
									defer: "classify",
									unsure: "unclear",
								},
								repeat: { exit: "defer", max_attempts: 2, exhausted: "unclear" },
							},
							score: {
								type: "decide",
								input,
								question: {
									type: "score",
									ask: "How complete is the request?",
									levels: ["Incomplete", "Adequate", "Detailed"],
									pass_at: 1,
									sure_at: 0.58,
								},
								then: { pass: "check", fail: "incomplete", unsure: "unclear" },
							},
							check: {
								type: "decide",
								input: "Request:",
								question: { type: "yes_no", ask: "Is the request ready?" },
								then: { yes: "filed", no: "review", unsure: "unclear" },
							},
							archived: { type: "end", result: "Already archived" },
							incomplete: { type: "end", result: "More information needed" },
							unclear: { type: "end", result: "Unclear category" },
							filed: { type: "end", result: "Request filed" },
							review: { type: "end", result: "Review requested" },
						} as const satisfies Record<string, AutomationNode>
						const automation = await client.automations.create({
							name: "Sort incoming requests",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Review the request." }] },
							],
							start: "classify",
							nodes,
						})
						const sampleRun = await client.automations.runWithInput(automation.id, {
							input: { note: "seed", urgent: true },
						})
						await expect
							.poll(() => client.automationRuns.retrieve(sampleRun.id))
							.toMatchObject({
								status: "succeeded",
							})
						const nextNodes = {
							...nodes,
							classify: {
								...nodes.classify,
								question: {
									...nodes.classify.question,
									options: {
										assess: "Assess a new request",
										defer: "Wait for details",
										triage: "The request has already been handled",
									},
									sure_at: 0.9,
								},
								then: { assess: "score", defer: "classify", unsure: "unclear", triage: "archived" },
							},
							score: {
								...nodes.score,
								question: {
									...nodes.score.question,
									levels: ["Incomplete", "Detailed", "Includes evidence"],
									pass_at: 2,
								},
							},
							check: {
								...nodes.check,
								input: `Request: ${input}`,
								question: { ...nodes.check.question, yes: "All supporting details are present." },
								then: { yes: "review", no: "filed", unsure: "unclear" },
							},
						}
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill, text } = connectionControls(browser)
								const selectStep = (id: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const target = [...document.querySelectorAll('[aria-label="Workflow map"] button')].find(button => button.title === ${JSON.stringify(id)})
											if (!target) return false
											if (target.getAttribute("aria-pressed") === "true") return true
											target.click()
											return false
										})()`),
										`selecting ${id} in the Workflow map`,
									)
								const choose = (id: string, option: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const select = document.getElementById(${JSON.stringify(id)})
											if (!select || select.disabled || ![...select.options].some(option => option.value === ${JSON.stringify(option)})) return false
											select.value = ${JSON.stringify(option)}
											select.dispatchEvent(new Event("change", { bubbles: true }))
											return true
										})()`),
										`choosing ${option} in ${id}`,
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
								await fill("#workflow-classify-criterion-assess", "Assess a new request")
								await fill("#workflow-classify-outcome-name", "unsure")
								await text("Choose a different name. “unsure” is a built-in outcome.")
								await text("Connect another route to archived before removing this outcome.")
								await text("This outcome controls the repeat route.")
								expect(
									await evaluate<boolean>(`document.querySelector('[aria-label="Remove outcome archive"]').disabled &&
									document.querySelector('[aria-label="Remove outcome defer"]').disabled`),
								).toBe(true)
								await click("Save workflow")
								await text("Add or clear the unfinished criteria on classify to continue.")
								expect((await client.automations.retrieve(automation.id)).revision).toBe(
									automation.revision,
								)
								await click("Clear draft")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.id === "workflow-classify-outcome-name" && document.activeElement.value === ""`,
										),
									"discarding the unfinished outcome and restoring focus",
								)
								await fill("#workflow-classify-outcome-name", "defer")
								await text("The outcome “defer” already exists.")
								await click("Edit workflow YAML")
								await text("Add or clear the unfinished criteria on classify to continue.")
								expect(
									await evaluate<string>(
										`document.getElementById("workflow-classify-outcome-name").value`,
									),
								).toBe("defer")
								await fill("#workflow-classify-outcome-name", "triage")
								await fill(
									"#workflow-classify-new-criterion",
									"The request has already been handled",
								)
								await click("Add outcome")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.id === "workflow-classify-criterion-triage"`,
										),
									"focusing the new outcome’s criteria",
								)
								expect(
									await evaluate<string>(
										`document.getElementById("workflow-classify-triage").value`,
									),
								).toBe("unclear")
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Tab",
									code: "Tab",
									windowsVirtualKeyCode: 9,
								})
								await send("Input.dispatchKeyEvent", {
									type: "keyUp",
									key: "Tab",
									code: "Tab",
									windowsVirtualKeyCode: 9,
								})
								expect(await evaluate<string>(`document.activeElement?.id`)).toBe(
									"workflow-classify-triage",
								)
								await choose("workflow-classify-triage", "archived")
								await click("Remove outcome archive")
								await fill("#workflow-classify-confidence", "0")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector("#workflow-classify-confidence")?.getAttribute("aria-invalid") === "true" &&
										[...document.querySelectorAll("button")].find(button => button.textContent.trim() === "Save workflow")?.disabled === true`),
									"blocking an invalid confidence value",
								)
								await selectStep("score")
								await until(
									() =>
										evaluate<boolean>(
											'document.querySelector("#workflow-score-confidence")?.value === "58"',
										),
									"the configured scoring confidence as a percentage",
								)

								await fill("#workflow-score-new-criterion", "Includes evidence")
								await click("Add level")
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.id === "workflow-score-level-3"`),
									"focusing the new scoring level",
								)
								await choose("workflow-score-pass-at", "3")
								await text("Choose a different first passing level before removing this one.")
								expect(
									await evaluate<boolean>(
										`document.querySelector('[aria-label="Remove level 3"]').disabled`,
									),
								).toBe(true)
								await click("Remove level 1")
								await until(
									() =>
										evaluate<boolean>(`document.getElementById("workflow-score-pass-at")?.value === "2" &&
										document.getElementById("workflow-score-level-2")?.value === "Includes evidence"`),
									"keeping the same passing criterion after removing a lower level",
								)
								await click("Open classify")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.id === "workflow-classify-confidence" &&
												document.activeElement.value === "0"`,
										),
									"the unfinished confidence edit after switching steps",
								)
								await fill("#workflow-classify-confidence", "90")
								await selectStep("check")
								await fill("#workflow-check-criterion-yes", "All supporting details are present.")
								await choose("workflow-check-yes", "review")
								await choose("workflow-check-no", "filed")
								expect(
									await evaluate<boolean>(`(() => {
									const editor = document.querySelector('[aria-label="Selected workflow node"]')
									return editor.scrollWidth <= editor.clientWidth + 1
								})()`),
								).toBe(true)

								await choose("workflow-past-delivery", sampleRun.id)
								await click("Pin this run's input")
								await text("Pinned input from run #1")
								await click("Load pinned input")
								await choose("workflow-check-input-sample", "trigger.body.note")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector("#workflow-check-input")?.value === ${JSON.stringify(nextNodes.check.input)}`,
										),
									"adding the field to the existing decision input",
								)
								await fill("#workflow-sample", '{"note":"borderline"}')
								await click("Test workflow")
								await text("Unclear category")
								expect((await client.automations.retrieve(automation.id)).revision).toBe(
									automation.revision,
								)
								expect(
									(await client.automations.runs.list(automation.id)).data.map(({ id }) => id),
								).toEqual([sampleRun.id])

								await click("Save workflow")
								const saved = await until(async () => {
									const current = await client.automations.retrieve(automation.id)
									return current.revision === automation.revision + 1 ? current : undefined
								}, "the saved decision revision")
								expect(saved.nodes).toEqual(nextNodes)
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Selected workflow node"] dt')].some(term =>
										term.textContent.trim() === "Question" &&
										term.nextElementSibling.textContent.trim() === "Is the request ready?"
									)`),
									"the readable question for the selected step after saving the Workflow",
								)
							}),
						)

						for (const [note, result, outcomes] of [
							["borderline", "Unclear category", ["unsure"]],
							["already_handled", "Already archived", ["triage"]],
							["await_details", "Unclear category", ["defer", "defer"]],
							["partial", "More information needed", ["assess", "fail"]],
							["complete", "Review requested", ["assess", "pass", "yes"]],
						] as const) {
							const receipt = await client.automations.runWithInput(automation.id, {
								input: { note },
							})
							const run = await until(async () => {
								const current = await client.automationRuns.retrieve(receipt.id)
								return current.status === "succeeded" ? current : undefined
							}, `the saved route for ${note}`)
							expect(run.result).toBe(result)
							expect(
								run.steps.flatMap((step) => (step.type === "decide" ? [step.exit] : [])),
							).toEqual(outcomes)
							if (note === "await_details") {
								expect(
									run.steps.flatMap(({ repeat }) => (repeat === undefined ? [] : [repeat])),
								).toEqual([
									{ attempt: 1, exhausted: false },
									{ attempt: 2, exhausted: true },
								])
							}
						}
						expect(
							decisions.find(({ state }) => state === "Request: complete")?.questions.answer.type,
						).toBe("noul")
						expect(
							decisions.flatMap(({ state, questions }) =>
								state === "complete" || state === "Request: complete" ? [questions.answer] : [],
							),
						).toMatchObject([
							{ type: "choice", criteria: nextNodes.classify.question.options },
							{ type: "score", criteria: nextNodes.score.question.levels },
							{ type: "noul", criteria: { true: nextNodes.check.question.yes } },
						])
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
