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
	"puts the keyboard focus in what a button opened, and never under a form's buttons",
	{ timeout: 180_000, tags: ["acceptance"] },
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
					const agent = await owner.agents.create({ name: "Greeter", model: "fixture" })
					const environment = await owner.environments.create({ name: "Desk" })
					const automation = await owner.automations.create({
						name: "Two steps",
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [{ type: "user.message", content: [{ type: "text", text: "Go" }] }],
						start: "finish",
						nodes: { finish: { type: "end", result: "Done" } },
					})
					const pause = await owner.automations.create({
						name: "Refused save",
						agent: agent.id,
						environment_id: environment.id,
						start: "pause",
						nodes: { pause: { type: "wait", for: 60, then: { out: null } } },
					})
					await owner.workspaces.members.create("ws_default", {
						identifier: "reader@example.test",
						display_name: "Reader",
						role: "member",
					})
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const { click, choose, fill, text } = connectionControls(browser)
							const press = async (key: "Tab" | "Enter") => {
								const input = { key, code: key, windowsVirtualKeyCode: key === "Tab" ? 9 : 13 }
								await send("Input.dispatchKeyEvent", {
									...input,
									type: "keyDown",
									...(key === "Enter" ? { text: "\r" } : {}),
								})
								await send("Input.dispatchKeyEvent", { ...input, type: "keyUp" })
							}
							// By Tab, as a person does: the page takes a focus moved by a script for its own.
							const focusOn = (label: string) =>
								until(async () => {
									const there = await evaluate<boolean>(
										`document.activeElement.matches("main button") && document.activeElement.textContent.trim() === ${JSON.stringify(label)}`,
									)
									if (!there) {
										await press("Tab")
									}
									return there
								}, label)
							const focused = () =>
								evaluate<string>(`(() => {
									const at = document.activeElement
									if (at === document.body) return "nothing"
									return at.getAttribute("aria-label") ?? at.labels?.[0]?.innerText ?? at.innerText.slice(0, 80)
								})()`)
							const open = async (label: string, then: string) => {
								await focusOn(label)
								await press("Enter")
								await until(
									async () => (await focused()) === then,
									`${label} to focus ${then}`,
									5000,
								).catch(async () => {})
								expect.soft([label, await focused()]).toEqual([label, then])
							}
							const visit = async (path: string, heading: string) => {
								await send("Page.navigate", { url: origin + path })
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector("main h1")?.textContent === ${JSON.stringify(heading)}`,
										),
									heading,
								)
							}

							await send("Page.navigate", { url: `${origin}/agents/new` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await text("OpenAPI toolsets")
							const hidden = async (width: number) => {
								await send("Emulation.setDeviceMetricsOverride", {
									width,
									height: 760,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await evaluate<void>(
									`scrollTo(0, 0); document.getElementById("agent-name")?.focus()`,
								)
								const covered: Array<string> = []
								for (let stop = 0; stop < 24; stop++) {
									await press("Tab")
									const under = await evaluate<string | null>(`(() => {
										const at = document.activeElement
										if (!at.closest("form")) return null
										const { left, top, width, height } = at.getBoundingClientRect()
										const over = document.elementFromPoint(left + width / 2, top + height / 2)
										return at.contains(over) || over?.contains(at) ? null : (at.id || at.innerText)
									})()`)
									if (under !== null) {
										covered.push(under)
									}
								}
								return covered
							}
							expect.soft(await hidden(1440)).toEqual([])
							expect.soft(await hidden(390)).toEqual([])

							await open("Choose a preset", "Start from a preset")
							await open("Add server", "Connector")
							await open("Add custom tool", "Name")
							await click("Discard draft")

							await visit(`/automations/${automation.id}`, "Two steps")
							await open("Edit workflow", "Workflow")
							await open("Cancel", "Edit workflow")
							await open("Edit triggers", "Platform events")
							await open("Cancel", "Edit triggers")
							await open("Draft workflow", "Workflow draft")
							await open("Close draft panel", "Draft workflow")

							// The API refuses a reference to a step that the workflow does not have.
							await visit(`/automations/${pause.id}`, "Refused save")
							await open("Edit workflow", "Workflow")
							await click("Add step", "summary")
							await choose("workflow-step-kind", "agent")
							await choose("workflow-step-position", "route:pause:out")
							await click("Insert step")
							await fill("#workflow-agent_1-prompt", "Use {{nodes.missing.output.text}}")
							await focusOn("Save workflow")
							await press("Enter")
							await text("must run before this reference")
							await until(
								() =>
									evaluate<boolean>(
										`document.activeElement.innerText.includes("must run before this reference")`,
									),
								"the reason of the refused save",
								5000,
							).catch(async () => {})
							expect.soft(await focused()).toContain("must run before this reference")
							const gap = await evaluate<number>(`(() => {
								const save = [...document.querySelectorAll("button")].find((at) => at.textContent.trim() === "Save workflow")
								const reason = [...document.querySelectorAll("[role=alert]")].find((at) => at.innerText.includes("must run before this reference"))
								return Math.round(save.getBoundingClientRect().top - reason.getBoundingClientRect().bottom)
							})()`)
							expect.soft(gap).toBeGreaterThanOrEqual(0)
							expect.soft(gap).toBeLessThan(60)
							await click("Cancel")
							await click("Discard changes")

							await visit("/members", "Members")
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const role = document.querySelector('select[aria-label="Role for reader@example.test"]')
										if (role === null) return false
										role.focus()
										role.value = "admin"
										role.dispatchEvent(new Event("change", { bubbles: true }))
										return true
									})()`),
								"the member's role",
							)
							await until(
								async () => (await focused()).startsWith("Change"),
								"the question",
								5000,
							).catch(async () => {})
							expect.soft(await focused()).toContain("Change reader@example.test to Admin?")
							const said = (words: string) =>
								until(
									() =>
										evaluate<boolean>(
											`[...document.querySelectorAll("[role=status]")].some((at) => at.innerText === ${JSON.stringify(words)})`,
										),
									words,
									5000,
								)
							await click("Save role")
							await said("reader@example.test is now Admin.")
							await click("Remove")
							await click("Confirm removal")
							await said("Removed reader@example.test.")
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
