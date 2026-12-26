import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"lets an added Agent step name the Agent and environment its Automation has no default for",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const created = await owner.agents.create({ name: "Greeter", model: "fixture" })
					const agent = await owner.agents.update(created.id, {
						version: created.version,
						system: "Greet by name.",
					})
					const desk = await owner.environments.create({ name: "Desk" })
					const lab = await owner.environments.create({ name: "Lab" })
					const automation = await owner.automations.create({
						name: "No defaults",
						start: "pause",
						nodes: { pause: { type: "wait", for: 60, then: { out: null } } },
					})
					// The API refuses to archive what a published Automation names; a draft can still name one.
					let archived: string | null = null
					const answer: typeof globalThis.fetch = async (input, init) => {
						const request = new Request(input, init)
						const { pathname } = new URL(request.url)
						const response = await apiFetch(request)
						return archived !== null && pathname === `/v1/environments/${archived}`
							? Response.json({
									...(await response.json()),
									archived_at: "2026-12-01T00:00:00.000Z",
								})
							: response
					}
					await withDashboard(answer, (origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const { click, choose, fill, text, saveWorkflow } = connectionControls(browser)
							/** Saves with the keyboard, so that the focus is on the button as it is for a person. */
							const pressSave = async () => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const save = [...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Save workflow" && !button.disabled);
											save?.focus();
											return save !== undefined && document.activeElement === save;
										})()`),
									"the focus on Save workflow",
								)
								const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
								await send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...key })
								await send("Input.dispatchKeyEvent", { type: "keyUp", ...key })
							}
							const open = (step: string) =>
								evaluate(
									`document.querySelector('[aria-label="Workflow map"] button[title=${JSON.stringify(step)}]')?.click()`,
								)
							const shown = (id: string) =>
								evaluate<string | null>(
									`document.getElementById(${JSON.stringify(id)})?.selectedOptions[0]?.textContent ?? null`,
								)
							await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Edit workflow")
							await click("Add step", "summary")
							await choose("workflow-step-kind", "agent")
							await choose("workflow-step-position", "route:pause:out")
							await click("Insert step")
							const focused = (id: string) =>
								until(
									() => evaluate<boolean>(`document.activeElement?.id === ${JSON.stringify(id)}`),
									`the focus on ${id}`,
								)
							await fill("#workflow-agent_1-prompt", "Say hello.")
							await open("pause")
							await until(
								() => evaluate<boolean>(`document.getElementById("workspace-agent") === null`),
								"the other step open",
							)
							await pressSave()
							await focused("workspace-agent")
							await text("agent_1: choose an Agent for this node")
							await choose("workspace-agent", agent.id)
							await text(`Greeter v${agent.version}`)
							await pressSave()
							await focused("workspace-environment")
							await choose("workspace-environment", desk.id)
							await saveWorkflow()
							const step = {
								type: "agent",
								agent: { type: "agent", id: agent.id, version: agent.version },
								environment_id: desk.id,
								prompt: "Say hello.",
								then: { done: null, needs_action: null, error: null },
							}
							expect((await owner.automations.retrieve(automation.id)).nodes).toMatchObject({
								agent_1: step,
							})

							await owner.agents.update(agent.id, { version: agent.version, system: "Greet." })
							await click("Edit workflow")
							await until(
								async () =>
									(await shown("workspace-agent"))?.startsWith(`Greeter v${agent.version}`),
								"the version the step names, not the newest",
							)
							expect(await shown("workspace-environment")).toBe("Desk")
							await choose("workspace-environment", lab.id)
							await saveWorkflow()
							expect((await owner.automations.retrieve(automation.id)).nodes).toMatchObject({
								agent_1: { ...step, environment_id: lab.id },
							})

							// Defaults that are set later leave the step's own choices in place, and can replace them.
							const current = await owner.automations.retrieve(automation.id)
							await owner.automations.update(automation.id, {
								revision: current.revision,
								agent: agent.id,
								environment_id: desk.id,
							})
							archived = lab.id
							await browser.reload()
							await click("Edit workflow")
							await open("agent_1")
							await until(
								async () => (await shown("workspace-environment")) === "Lab (archived)",
								"the archived environment of the step",
							)
							expect(await shown("workspace-agent")).toContain(`Greeter v${agent.version}`)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: true,
							})
							expect(
								await evaluate<number>("document.documentElement.scrollWidth - innerWidth"),
							).toBeLessThanOrEqual(0)
							await click("Use the Automation's Agent")
							await click("Use the Automation's Environment")
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById("workspace-agent") === null && document.getElementById("workspace-environment") === null`,
									),
								"the step without choices of its own",
							)
							await saveWorkflow()
							const restored = (await owner.automations.retrieve(automation.id)).nodes?.["agent_1"]
							expect(restored).toMatchObject({ type: "agent", prompt: "Say hello." })
							expect(restored).not.toHaveProperty("agent")
							expect(restored).not.toHaveProperty("environment_id")
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
