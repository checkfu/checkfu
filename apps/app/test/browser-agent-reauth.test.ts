import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const model = "browser-journey-model"

it.skipIf(!required && !chrome)(
	"recovers an Agent create and keeps an Agent edit after signing in again",
	{ timeout: 90_000, tags: ["acceptance", "browser-agent-save-reauth"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const name = "River archive helper"
						const instructions = "Summarize the last reading room catalog update."
						const writes: Array<{ key: string; body: unknown }> = []
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/agents") {
								return apiFetch(request)
							}
							const key = request.headers.get("idempotency-key")
							assert.ok(key)
							const body = await request.clone().json()
							const response = await apiFetch(request)
							writes.push({ key, body })
							if (writes.length !== 1) {
								return response
							}
							expect(response.ok).toBe(true)
							return Response.json(
								{ error: { type: "upstream_error", message: "The save response was lost." } },
								{ status: 503 },
							)
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
											if (button.disabled || !button.getClientRects().length || button.textContent.trim() !== ${JSON.stringify(label)}) return false
											button.click()
											return true
										})`),
										label,
									)
								const fill = async (selector: string, text: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const field = document.querySelector(${JSON.stringify(selector)})
											if (!field || field.disabled) return false
											field.focus()
											field.select()
											return field === document.activeElement
										})()`),
										selector,
									)
									await send("Input.insertText", { text })
								}
								await send("Page.navigate", { url: origin + "/agents/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await fill("#agent-name", name)
								await fill("#agent-model", model)
								await fill("#agent-system", instructions)
								await click("Create and test")
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('main')?.innerText.includes('The save response was lost.') === true",
										),
									"the uncertain Agent save",
								)
								const saved = await until(
									async () => (await owner.agents.list()).data[0],
									"the committed Agent",
								)
								expect(writes).toHaveLength(1)
								const documentStart = await evaluate<number>("performance.timeOrigin")
								expect(
									await evaluate(
										"fetch('/auth/sign-out', { method: 'POST' }).then(response => response.status)",
									),
								).toBe(204)
								await click("Create and test")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === '/agents/new' && !!document.querySelector('input[name="key"]')`,
										),
									"sign-in in the original Agent editor",
									8000,
								)
								await fill('input[name="key"]', TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('#agent-name')?.value === ${JSON.stringify(name)} &&
										document.querySelector('#agent-system')?.value === ${JSON.stringify(instructions)} &&
										document.activeElement?.textContent.trim() === 'Create and test'`),
									"the original draft with focus on Create and test",
								)
								expect(await evaluate("performance.timeOrigin")).toBe(documentStart)
								expect(writes).toHaveLength(1)
								await click("Create and test")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === '/sessions/new' && new URLSearchParams(location.search).get('agent') === ${JSON.stringify(saved.id)} && new URLSearchParams(location.search).get('agent_version') === '1'`,
										),
									"the test Session draft for the original Agent",
								)
								expect(writes).toEqual([writes[0], writes[0]])
								expect((await owner.agents.list()).data.map(({ id }) => id)).toEqual([saved.id])
								expect(await owner.agents.retrieve(saved.id)).toMatchObject({
									name,
									system: instructions,
									version: 1,
								})

								const agentPath = `/agents/${saved.id}`
								const revised = "Use the catalog date to name the newest reading room guide."
								await send("Page.navigate", { url: origin + agentPath })
								await click("Edit")
								await fill("#agent-system", revised)
								expect(
									await evaluate(
										"fetch('/auth/sign-out', { method: 'POST' }).then(response => response.status)",
									),
								).toBe(204)
								await click("Save and test")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify(agentPath)} && !!document.querySelector('input[name="key"]')`,
										),
									"sign-in in the open Agent edit",
								)
								await fill('input[name="key"]', TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('#agent-system')?.value === ${JSON.stringify(revised)} && document.activeElement?.textContent.trim() === 'Save and test'`,
										),
									"the original Agent edit with focus on Save and test",
								)
								expect((await owner.agents.retrieve(saved.id)).version).toBe(1)
								await click("Save and test")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === '/sessions/new' && new URLSearchParams(location.search).get('agent') === ${JSON.stringify(saved.id)} && new URLSearchParams(location.search).get('agent_version') === '2'`,
										),
									"the test Session draft for the exact Agent edit",
								)
								expect(await owner.agents.retrieve(saved.id)).toMatchObject({
									system: revised,
									version: 2,
								})
								expect((await owner.sessions.list()).data).toEqual([])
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
