import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import {
	enterDashboardKey,
	goBackWithHeldRestore,
	openDashboardLink,
	until,
	withChrome,
} from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const model = "browser-journey-model"

it.skipIf(!required && !chrome)(
	"keeps Agent edits until they are discarded or saved for a test Session",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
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
						const system = "Answer with the reading room hours."
						const agent = await owner.agents.create({
							name: "Reading room assistant",
							model,
							system,
						})
						const path = `/agents/${agent.id}`
						const draft = "Include the closing time in the first sentence."
						const refresh = Promise.withResolvers<void>()
						let holdRefresh = false
						let refreshStarted = false
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (
								holdRefresh &&
								request.method === "GET" &&
								new URL(request.url).pathname === `/v1${path}`
							) {
								refreshStarted = true
								await refresh.promise
							}
							return apiFetch(request)
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, fill } = connectionControls(browser)
								const at = (href: string) =>
									until(
										() => evaluate<boolean>(`location.pathname === ${JSON.stringify(href)}`),
										`the ${href} page`,
									)
								const instructions = () =>
									evaluate<string | undefined>(`document.querySelector('#agent-system')?.value`)
								const review = (title: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal h3')?.textContent === ${JSON.stringify(title)} && document.activeElement?.textContent.trim() === 'Keep editing'`,
											),
										"the focused draft review",
										5000,
									)
								const edit = async () => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const edit = [...document.querySelectorAll('main button')]
												.find((button) => button.textContent.trim() === "Edit")
											edit?.focus()
											return edit !== undefined && document.activeElement === edit
										})()`),
										"an actionable Edit button",
									)
									const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
									await send("Input.dispatchKeyEvent", { ...key, type: "keyDown", text: "\r" })
									await send("Input.dispatchKeyEvent", { ...key, type: "keyUp" })
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.matches('[role="region"][aria-label="Agent editor"]') === true`,
											),
										"focus on the Agent editor",
									)
								}
								const editFocused = () =>
									until(
										() =>
											evaluate<boolean>(
												'document.activeElement?.matches("main button") && document.activeElement.textContent.trim() === "Edit"',
											),
										"focus back on Edit",
									)
								await send("Page.navigate", { url: origin + "/agents" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openDashboardLink(evaluate, path)
								await edit()
								expect(await until(instructions, "the untouched Agent editor")).toBe(system)
								await click("Cancel")
								await editFocused()
								await edit()
								await until(instructions, "the reopened Agent editor")
								await openDashboardLink(evaluate, "/sessions")
								await at("/sessions")
								await evaluate("history.back()")
								await at(path)
								await click("Edit")
								await fill("#agent-system", draft)
								await openDashboardLink(evaluate, "/sessions")
								await review("Leave without saving?")
								await at(path)
								await click("Keep editing")
								expect(await instructions()).toBe(draft)
								await click("Cancel")
								await review("Discard the unsaved agent changes?")
								await click("Keep editing")
								expect(await instructions()).toBe(draft)
								await click("Cancel")
								await review("Discard the unsaved agent changes?")
								await click("Discard changes")
								await editFocused()
								await edit()
								expect(await until(instructions, "the untouched editor after discard")).toBe(system)
								await fill("#agent-system", draft)
								expect(await owner.agents.retrieve(agent.id)).toMatchObject({
									version: agent.version,
									system,
								})
								const releaseHistory = await goBackWithHeldRestore(evaluate)
								await review("Leave without saving?")
								await click("Discard and leave")
								await releaseHistory()
								await at("/agents")
								await openDashboardLink(evaluate, path)
								await click("Edit")
								expect(await until(instructions, "the Agent editor after discarding")).toBe(system)
								const saved = "List opening hours first."
								await fill("#agent-system", saved)
								holdRefresh = true
								try {
									await click("Save new version")
									await editFocused()
									await until(async () => refreshStarted, "the held post-save Agent read")
									expect(await owner.agents.retrieve(agent.id)).toMatchObject({
										version: agent.version + 1,
										system: saved,
									})
									await edit()
									expect(
										await until(instructions, "the saved Agent revision in the reopened editor"),
									).toBe(saved)
								} finally {
									holdRefresh = false
									refresh.resolve()
								}
								await fill("#agent-system", draft)
								await click("Save and test")
								await at("/sessions/new")
								expect(
									await evaluate(`Object.fromEntries(new URLSearchParams(location.search))`),
								).toMatchObject({ agent: agent.id, agent_version: String(agent.version + 2) })
								expect(await owner.agents.retrieve(agent.id)).toMatchObject({
									version: agent.version + 2,
									system: draft,
								})
								expect(
									await evaluate<boolean>(`document.querySelector('dialog:modal') === null`),
								).toBe(true)
							}),
						)
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"recovers an Agent create and keeps an Agent edit after signing in again",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const editRead = Promise.withResolvers<void>()
					try {
						const name = "River archive helper"
						const instructions = "Summarize the last reading room catalog update."
						const writes: Array<{ key: string; body: unknown }> = []
						const editWrites: Array<unknown> = []
						let holdAgentRead: string | undefined
						let editReadStarted = false
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const { pathname } = new URL(request.url)
							if (
								request.method === "GET" &&
								pathname === holdAgentRead &&
								request.headers.has("authorization")
							) {
								holdAgentRead = undefined
								editReadStarted = true
								await editRead.promise
							}
							if (request.method === "POST" && pathname.startsWith("/v1/agents/")) {
								editWrites.push(await request.clone().json())
							}
							if (request.method !== "POST" || pathname !== "/v1/agents") {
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
								await openDashboardLink(evaluate, "/environments")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === "/environments" && !document.querySelector("#agent-name")`,
										),
									"Environments replaced the editor after the lost response",
								)
								await openDashboardLink(evaluate, "/agents")
								await openDashboardLink(evaluate, "/agents/new")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector("#agent-name")?.value === ${JSON.stringify(name)}`,
										),
									"the uncertain create draft in the reopened editor",
								)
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
								const editDocumentStart = await evaluate<number>("performance.timeOrigin")
								const expire = async () =>
									expect(
										await evaluate<number>(
											"fetch('/auth/sign-out', { method: 'POST' }).then(response => response.status)",
										),
									).toBe(204)
								await expire()
								await evaluate<void>(`(() => {
									for (const value of ["hidden", "visible"]) {
										Object.defineProperty(document, "visibilityState", { configurable: true, value })
										document.dispatchEvent(new Event("visibilitychange"))
									}
									Reflect.deleteProperty(document, "visibilityState")
								})()`)
								await until(
									() =>
										evaluate<boolean>(
											'location.pathname === "/sign-in" || !!document.querySelector("#agent-edit-sign-in-key")',
										),
									"sign-in after returning to the edited Agent",
								)
								expect(await evaluate<string>("location.pathname")).toBe(agentPath)
								expect(editWrites).toEqual([])
								const otherDescription = "Instructions maintained by the reading room team."
								await owner.agents.update(saved.id, {
									version: 1,
									description: otherDescription,
								})
								holdAgentRead = `/v1${agentPath}`
								await fill("#agent-edit-sign-in-key", TEST_API_KEY)
								await click("Sign in")
								try {
									await until(() => editReadStarted, "the authenticated read of the latest Agent")
									await until(
										() =>
											evaluate<boolean>(
												'document.querySelector("main").innerText.includes("Checking the latest Agent")',
											),
										"the latest Agent check before opening the draft",
									)
									expect(
										await evaluate<boolean>(
											`[...document.querySelectorAll('main button')].some(button =>
											button.textContent === "Save and test" && !button.disabled && !!button.getClientRects().length)`,
										),
									).toBe(false)
									expect(editWrites).toEqual([])
								} finally {
									editRead.resolve()
								}
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.getAttribute("aria-label") === "Agent editor" &&
										document.querySelector('#agent-system')?.value === ${JSON.stringify(revised)}`),
									"focus back in the original Agent draft",
								)
								expect(await evaluate("performance.timeOrigin")).toBe(editDocumentStart)
								await click("Apply my edits to v2")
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
								expect((await owner.agents.retrieve(saved.id)).version).toBe(2)
								await click("Save and test")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === '/sessions/new' && new URLSearchParams(location.search).get('agent') === ${JSON.stringify(saved.id)} && new URLSearchParams(location.search).get('agent_version') === '3'`,
										),
									"the test Session draft for the exact Agent edit",
								)
								expect(await owner.agents.retrieve(saved.id)).toMatchObject({
									system: revised,
									description: otherDescription,
									version: 3,
								})
								expect(editWrites).toEqual([
									expect.objectContaining({ version: 2, system: revised }),
								])
								expect((await owner.sessions.list()).data).toEqual([])
							}),
						)
					} finally {
						editRead.resolve()
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
