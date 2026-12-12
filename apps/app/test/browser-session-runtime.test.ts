import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { FileId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { harnessLabel } from "../src/harness-labels.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const runtimeTask = "Summarize the reading notes."
const originalRuntime = { harness: "pi", model: "gpt-4o-mini" } as const
const alternateRuntime = { harness: "pi", model: "claude-sonnet-4-6" } as const
const incompatibleRuntime = { harness: "pi", model: "unknown-unsupported-model-v0" } as const

it.skipIf(!required && !chrome)(
	"changes a Session runtime model in Chrome and keeps its original message and file",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the Session runtime journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const connection = {
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					}
					const owner = new Checkfu(connection)
					try {
						const agent = await owner.agents.create({
							name: "Reading assistant",
							harness: originalRuntime.harness,
							model: originalRuntime.model,
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const uploaded = await owner.files.upload({
							body: new TextEncoder().encode("Chapter 1 notes"),
							filename: "reading.txt",
							content_type: "text/plain",
						})
						const session = await owner.sessions.create({
							agent: agent.id,
							environment_id: environment.id,
							resources: [
								{ type: "file", file_id: FileId.make(uploaded.id), mount_path: "reading.txt" },
							],
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: runtimeTask }] },
							],
						})
						await until(async () => {
							const current = await owner.sessions.retrieve(session.id)
							return current.status === "idle" && current.turn === 1 ? current : undefined
						}, "the initial Session turn to settle")

						const persisted = async (
							runtime: { readonly harness: string; readonly model: string },
							generation: number,
						) => {
							const latest = await owner.sessions.retrieve(session.id)
							assert.equal(latest.runtime?.harness, runtime.harness)
							assert.equal(latest.runtime?.model.id, runtime.model)
							assert.equal(latest.runtime?.generation, generation)
							assert.equal(latest.agent.model.id, originalRuntime.model)
							assert.equal(latest.resources.length, 1)
						}

						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const detail = "section[aria-label='Session details']"
								const click = (label: string, selector = "button") =>
									until(
										() =>
											evaluate<boolean>(`
							[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
								if (control.disabled || control.getClientRects().length === 0 ||
									control.textContent.trim() !== ${JSON.stringify(label)}) return false
								control.click()
								return true
							})
						`),
										label,
									)
								const contains = (text: string) =>
									until(
										() =>
											evaluate<boolean>(`
							document.querySelector("main")?.innerText.includes(${JSON.stringify(text)})
						`),
										text,
									)
								const summaryModel = (model: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll(
											'[aria-label="Session summary"] dt'
										)].some(term => term.textContent === "Model" &&
											term.nextElementSibling?.textContent === ${JSON.stringify(model)})`),
										"the current model in the Session summary",
									)
								const currentRuntime = ({ harness, model }: { harness: string; model: string }) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
						const terms = [...document.querySelectorAll(${JSON.stringify(detail + " dt")})]
						const value = (label) => terms.find(term => term.textContent.trim() === label)
							?.nextElementSibling?.textContent.trim()
						return value("Harness") === ${JSON.stringify(harnessLabel(harness))} &&
							value("Model") === ${JSON.stringify(model)}
					})()`),
										`the saved ${harnessLabel(harness)} runtime with model ${model}`,
									)
								const select = async ({ harness, model }: { harness: string; model: string }) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
								const section = document.querySelector(${JSON.stringify(detail)})
								const form = section?.querySelector("details:has(select)")
								if (!form) return false
								if (!form.open) form.querySelector("summary").click()
								const control = form.querySelector("select")
								if (!form.open || !control || control.matches(":disabled")) return false
								control.value = ${JSON.stringify(harness)}
								control.dispatchEvent(new Event("change", { bubbles: true }))
								return true
							})()`),
										"the enabled harness selector",
									)
									await until(
										() =>
											evaluate<boolean>(`(() => {
								const field = document.querySelector(${JSON.stringify(detail + " form input[required]")})
								if (!field || field.matches(":disabled")) return false
								field.focus()
								field.select()
								return document.activeElement === field
							})()`),
										"the model field",
									)
									await send("Input.insertText", { text: model })
									await click("Use for future turns", detail + " button")
								}
								const destination = `${origin}/sessions/${session.id}`
								await send("Page.navigate", { url: destination })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await contains(runtimeTask)
								await summaryModel(originalRuntime.model)
								const sourceSession = await owner.sessions.retrieve(session.id)
								const pinnedAgent = sourceSession.agent
								const review = "The source session uses"
								await click("Schedule this session", "a")
								await contains(`Runs use agent v${pinnedAgent.version}.`)
								assert.equal(
									await evaluate<boolean>(
										`document.querySelector("main")?.innerText.includes(${JSON.stringify(review)})`,
									),
									false,
								)
								await send("Page.navigate", { url: destination })
								await contains(runtimeTask)
								await click("Session details")
								await currentRuntime(originalRuntime)
								await select(incompatibleRuntime)
								await contains(incompatibleRuntime.model)
								await currentRuntime(originalRuntime)
								await select(alternateRuntime)
								await currentRuntime(alternateRuntime)
								await summaryModel(alternateRuntime.model)
								await persisted(alternateRuntime, 1)
								await click("Schedule this session", "a")
								await contains(`${review} Pi with ${alternateRuntime.model}.`)
								await contains(
									`Scheduled runs use agent v${pinnedAgent.version} with Pi and ${originalRuntime.model}.`,
								)
								await click("Create automation")
								const scheduled = await until(
									async () => (await owner.automations.list()).data[0],
									"the automation saved from the selected Session",
								)
								assert.deepEqual(scheduled.agent, {
									id: pinnedAgent.id,
									version: pinnedAgent.version,
								})
								await persisted(alternateRuntime, 1)
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/automations/" + scheduled.id)}`,
										),
									"the saved Automation in the dashboard",
								)
								await send("Page.navigate", { url: destination })
								await contains(runtimeTask)
								await click("Session details")
								await currentRuntime(alternateRuntime)
								await click("Resources (1)", "summary")
								await contains("/mnt/session/uploads/reading.txt")
							}),
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
