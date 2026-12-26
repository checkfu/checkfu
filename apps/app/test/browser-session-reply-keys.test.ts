import assert from "node:assert/strict"
import { setTimeout as sleep } from "node:timers/promises"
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
	"keeps the keyboard in the reply field after Send, and no control under the reply form",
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
					const agent = await owner.agents.create({ name: "Greeter", model: "fixture" })
					const environment = await owner.environments.create({ name: "Desk" })
					const session = await owner.sessions.create({
						agent: agent.id,
						environment_id: environment.id,
						title: "Long talk",
					})
					for (let line = 1; line <= 12; line++) {
						await owner.sessions.events.send(session.id, {
							events: [
								{ type: "user.message", content: [{ type: "text", text: `Question ${line}` }] },
							],
						})
					}
					let sends = 0
					const slowSend: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						if (request.method === "POST" && new URL(request.url).pathname.endsWith("/events")) {
							sends += 1
							await sleep(500)
						}
						return apiFetch(request)
					}
					await withDashboard(
						slowSend,
						(origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click } = connectionControls(browser)
								const press = async (key: "Tab" | "Enter", modifiers = 0) => {
									const input = {
										key,
										code: key,
										windowsVirtualKeyCode: key === "Tab" ? 9 : 13,
										modifiers,
									}
									await send("Input.dispatchKeyEvent", {
										...input,
										type: "keyDown",
										...(key === "Enter" ? { text: "\r" } : {}),
									})
									await send("Input.dispatchKeyEvent", { ...input, type: "keyUp" })
								}
								const focused = () =>
									evaluate<string>(
										`document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent.trim().slice(0, 40)`,
									)
								await send("Page.navigate", { url: `${origin}/sessions/${session.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const field = document.querySelector('textarea[aria-label="Message"]')
										field?.focus()
										return field !== null && document.activeElement === field
									})()`),
									"the reply field",
								)

								for (const by of ["the Send button", "Control and Enter"]) {
									const before = sends
									await send("Input.insertText", { text: `Sent by ${by}` })
									if (by === "the Send button") {
										await until(async () => {
											const there = (await focused()) === "Send"
											if (!there) {
												await press("Tab")
											}
											return there
										}, "Send")
										await press("Enter")
									} else {
										await press("Enter", 2)
									}
									await until(() => sends === before + 1, `one send by ${by}`)
									const seen = new Set([await focused()])
									await until(async () => {
										seen.add(await focused())
										return evaluate<boolean>(
											`document.querySelector('textarea[aria-label="Message"]').value === ""`,
										)
									}, "the field to be empty")
									seen.add(await focused())
									expect.soft([by, ...seen]).toEqual([by, "Message"])
								}

								const covered = async (width: number) => {
									await send("Emulation.setDeviceMetricsOverride", {
										width,
										height: 760,
										deviceScaleFactor: 1,
										mobile: false,
									})
									await evaluate<void>(
										`scrollTo(0, 0); document.querySelector("main h1").setAttribute("tabindex", "-1"); document.querySelector("main h1").focus()`,
									)
									const under: Array<string> = []
									let stops = 0
									for (; stops < 60 && (await focused()) !== "Message"; stops++) {
										await press("Tab")
										const hidden = await evaluate<string | null>(`(() => {
										const at = document.activeElement
										const form = document.querySelector('textarea[aria-label="Message"]').form
										if (form.contains(at)) return null
										const box = at.getBoundingClientRect()
										return box.bottom > form.getBoundingClientRect().top && box.top < form.getBoundingClientRect().bottom && box.left < form.getBoundingClientRect().right && box.right > form.getBoundingClientRect().left
											? (at.getAttribute("aria-label") ?? at.textContent.trim().slice(0, 40)) : null
									})()`)
										if (hidden !== null) {
											under.push(hidden)
										}
									}
									expect(stops).toBeGreaterThan(12)
									return under
								}
								expect.soft(await covered(1440)).toEqual([])
								expect.soft(await covered(390)).toEqual([])
							}),
						TEST_API_KEY,
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
