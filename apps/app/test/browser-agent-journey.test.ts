import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Checkfu, secret } from "@checkfu/sdk"
import type { JsonSessionEvent } from "@checkfu/sdk/client"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import {
	enterDashboardKey,
	openDashboardLink,
	openSessionOptions,
	until,
	withChrome,
} from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const model = "browser-journey-model"

it.skipIf(!required && !chrome)(
	"switches starter presets and saves an editable research agent",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, fill } = connectionControls(browser)
								await browser.send("Page.navigate", { url: origin + "/agents/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Choose a preset")
								for (const name of ["Coding", "Shell", "Plain assistant", "Research"]) {
									await click(name)
									await until(
										() =>
											browser.evaluate<boolean>(
												"document.querySelector('#agent-name').value===" +
													JSON.stringify(name) +
													" && !!document.querySelector('#agent-model').value && !!document.querySelector('#agent-system').value",
											),
										"filled " + name,
									)
								}
								await fill("#agent-system", "Consult primary sources.")
								await click("Create agent")
								await until(
									() =>
										browser.evaluate<boolean>(
											"location.pathname.startsWith('/agents/')&&location.pathname!=='/agents/new'",
										),
									"saved research agent",
								)
								const saved = (await client.agents.list()).data[0]
								expect(saved).toMatchObject({
									name: "Research",
									system: "Consult primary sources.",
									tools: [
										{
											type: "agent_toolset",
											default_config: { enabled: false },
											configs: ["web_search", "web_fetch", "web_extract"].map((name) => ({
												name,
												enabled: true,
											})),
										},
									],
								})
							}),
						)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
it.skipIf(!required && !chrome)(
	"opens provider credentials after selecting an Agent harness and restores focus on cancel",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(() =>
					withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { click, choose } = connectionControls(browser)
							await browser.send("Page.navigate", { url: `${origin}/agents/new` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await choose("agent-harness", "pi")
							await click("Add provider key")
							await click("Cancel")
							await until(
								() =>
									browser.evaluate<boolean>(
										`document.activeElement?.textContent.trim() === "Add provider key"`,
									),
								"focus returning to Add provider key",
							)
							expect(await browser.evaluate(`document.querySelector('#agent-harness').value`)).toBe(
								"pi",
							)
						}),
					),
				)
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"archives only the Agent revision explicitly confirmed in Chrome",
	{ timeout: 60_000, tags: ["acceptance"] },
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
					try {
						const agent = await owner.agents.create({ name: "Reading room assistant", model })
						const path = "/agents/" + agent.id
						const archiveRequests: Array<string | null> = []
						await withDashboard(
							async (input, init) => {
								const request = new Request(input, init)
								const url = new URL(request.url)
								if (request.method === "POST" && url.pathname === "/v1" + path + "/archive") {
									archiveRequests.push(url.searchParams.get("version"))
								}
								return apiFetch(request)
							},
							(origin) =>
								withChrome(chrome, async ({ send, evaluate }) => {
									const contains = (text: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`,
												),
											text,
										)
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
													if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled) return false;
													button.click();
													return true;
												})`),
											label,
										)
									const focused = (label: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.textContent.trim() === ${JSON.stringify(label)}`,
												),
											`focus on ${label}`,
										)
									const review = async (name: string, version: number) => {
										await click("Archive")
										await contains(`Archive ${name} (v${version})?`)
										await focused("Cancel")
									}
									const confirmButton = `[...document.querySelectorAll('main button')].find(button => button.textContent.trim() === 'Archive agent')`
									const contrast = (hovered: boolean) =>
										evaluate<number>(`(async () => {
											const button = ${confirmButton}
											if (button.matches(':hover') !== ${hovered}) throw new Error('Archive hover state differs')
											await Promise.all(button.getAnimations().map(animation => animation.finished))
											const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
											const sample = (paint) => {
												canvas.fillStyle = paint
												canvas.fillRect(0, 0, 1, 1)
											}
											const luminance = () => {
												const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((byte) => {
													const value = byte / 255
													return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
												})
												return r * 0.2126 + g * 0.7152 + b * 0.0722
											}
											const layers = []
											for (let element = button; element; element = element.parentElement) {
												layers.unshift(getComputedStyle(element).backgroundColor)
											}
											for (const paint of layers) sample(paint)
											const background = luminance()
											sample(getComputedStyle(button).color)
											const foreground = luminance()
											return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05)
										})()`)
									await send("Page.navigate", { url: origin + path })
									await enterDashboardKey({ send, evaluate }, TEST_API_KEY)
									await click("Sign in")
									await review(agent.name, agent.version)
									for (const theme of ["light", "dark"]) {
										const applied = () =>
											evaluate<boolean>(`document.documentElement.classList.contains('${theme}')`)
										if (!(await applied())) {
											await evaluate(
												`document.querySelector('button[aria-label="Switch to ${theme} theme"]').click()`,
											)
											await until(applied, `the ${theme} theme`)
										}
										await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 })
										expect(
											await contrast(false),
											`${theme} theme archive confirmation`,
										).toBeGreaterThanOrEqual(4.5)
										const at = await evaluate<{ x: number; y: number }>(`(() => {
											const rect = (${confirmButton}).getBoundingClientRect()
											return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
										})()`)
										await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at })
										expect(
											await contrast(true),
											`${theme} theme hovered archive confirmation`,
										).toBeGreaterThanOrEqual(4.5)
									}
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: true,
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: "Escape",
										code: "Escape",
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: "Escape",
										code: "Escape",
									})
									await focused("Archive")
									expect(archiveRequests).toEqual([])
									expect((await owner.agents.retrieve(agent.id)).archived_at).toBeNull()

									await review(agent.name, agent.version)
									const latest = await owner.agents.update(agent.id, {
										version: agent.version,
										name: "Reading room catalog assistant",
									})
									await click("Archive agent")
									await contains("Agent version does not match.")
									await contains(latest.name)
									expect(archiveRequests).toEqual([String(agent.version)])
									expect(await owner.agents.retrieve(agent.id)).toMatchObject({
										version: latest.version,
										archived_at: null,
									})
									await review(latest.name, latest.version)
									await click("Archive agent")
									await contains("Archived")
									const archived = await owner.agents.retrieve(agent.id)
									expect(archived).toMatchObject({ version: latest.version, name: latest.name })
									expect(archived.archived_at).not.toBeNull()
									expect((await owner.agents.list()).data.map(({ id }) => id)).not.toContain(
										agent.id,
									)
									expect(archiveRequests).toEqual([String(agent.version), String(latest.version)])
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

it.skipIf(!required && !chrome)(
	"creates and tests a replies-only Agent, then uses the exact revision saved in the editor",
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
					try {
						const name = "Reading room assistant"
						const instructions = "List two titles from the reading room."
						const revised = "Use short labels for the two titles."
						const task = "Read the catalog entry for River Maps."
						const server = "https://catalog.example.test/mcp"
						const environment = await owner.environments.create(
							{
								name: "Reading room",
							},
							{ idempotencyKey: "first-test-workspace" },
						)
						const vault = await owner.vaults.create(
							{ display_name: "Catalog access" },
							{ idempotencyKey: "catalog-test-vault" },
						)
						const account = await owner.vaults.credentials.create(vault.id, {
							display_name: "Catalog account",
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: [server] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								token: secret("catalog-fixture-token"),
							},
						})
						let agentCreateRequests = 0
						let holdAgentCreate = false
						const releaseAgentCreate = Promise.withResolvers<void>()
						await withDashboard(
							async (input, init) => {
								const request = new Request(input, init)
								if (request.method === "POST" && new URL(request.url).pathname === "/v1/agents") {
									agentCreateRequests++
									if (holdAgentCreate) {
										await releaseAgentCreate.promise
									}
								}
								return apiFetch(request)
							},
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`
								[...document.querySelectorAll('main button')].some(button => {
									if (button.disabled || !button.getClientRects().length || button.textContent.trim() !== ${JSON.stringify(label)}) return false;
									button.click(); return true;
								})`),
											label,
											8000,
										)
									const fill = async (selector: string, text: string) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
									const field = document.querySelector(${JSON.stringify(selector)});
									if (!field || field.disabled) return false;
									field.focus(); field.select(); return document.activeElement === field;
								})()`),
											selector,
										)
										await send("Input.insertText", { text })
									}
									const setup = () =>
										until(
											() =>
												evaluate<{
													id: string
													version: string
													accounts: boolean
												} | null>(`(() => {
								if (location.pathname !== '/sessions/new' || !document.querySelector('#session-task')) return null;
								const query = new URLSearchParams(location.search);
								return { id: query.get('agent'), version: query.get('agent_version'), accounts: query.has('mcp_accounts') };
							})()`),
											"a new Session draft from the saved Agent revision",
										)
									const chooseOption = (selector: string, value: string) =>
										until(
											() =>
												evaluate<boolean>(`(() => {
											const select = document.querySelector(${JSON.stringify(selector)});
											const id = ${JSON.stringify(value)};
											if (!select || ![...select.options].some(option => option.value === id && !option.disabled)) return false;
											select.value = id;
											select.dispatchEvent(new Event('change', { bubbles: true }));
											return true;
										})()`),
											`the choice ${value} in ${selector}`,
										)
									await send("Page.navigate", { url: origin + "/agents/new" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									const viewport = (width: number) =>
										send("Emulation.setDeviceMetricsOverride", {
											width,
											height: 844,
											deviceScaleFactor: 1,
											mobile: false,
										})
									const editorLayout = () =>
										evaluate<{
											sharedDefinition: boolean
											nameTop: number
											descriptionTop: number
											promptTop: number
											harnessTop: number
											modelTop: number
											overflow: boolean
										} | null>(`(() => {
										const field = id => document.getElementById(id)
										const name = field("agent-name")
										const description = field("agent-description")
										const prompt = field("agent-system")
										const harness = field("agent-harness")
										const model = field("agent-model")
										if (!name || !description || !prompt || !harness || !model) return null
										return {
											sharedDefinition: name.closest("section") === prompt.closest("section"),
											nameTop: name.getBoundingClientRect().top,
											descriptionTop: description.getBoundingClientRect().top,
											promptTop: prompt.getBoundingClientRect().top,
											harnessTop: harness.getBoundingClientRect().top,
											modelTop: model.getBoundingClientRect().top,
											overflow: document.documentElement.scrollWidth > innerWidth,
										}
									})()`)
									await viewport(390)
									const phone = await until(editorLayout, "the phone Agent editor")
									expect(phone.sharedDefinition).toBe(true)
									expect(phone.nameTop).toBeLessThan(phone.descriptionTop)
									expect(phone.descriptionTop).toBeLessThan(phone.promptTop)
									expect(phone.promptTop).toBeLessThan(phone.harnessTop)
									expect(phone.harnessTop).toBeLessThan(phone.modelTop)
									expect(phone.overflow).toBe(false)
									await viewport(1440)
									const desktop = await until(editorLayout, "the desktop Agent editor")
									expect(desktop.nameTop).toBeCloseTo(desktop.descriptionTop)
									expect(desktop.promptTop).toBeLessThan(desktop.harnessTop)
									expect(desktop.harnessTop).toBeCloseTo(desktop.modelTop)
									expect(desktop.overflow).toBe(false)
									const reopenEditor = async () => {
										await openDashboardLink(evaluate, "/agents/new")
										await until(
											() => evaluate<boolean>(`document.querySelector("#agent-system") !== null`),
											"returned to Agent editor",
										)
									}
									const closeAndReopen = async (label: string) => {
										await click(label)
										await until(
											() => evaluate<boolean>(`location.pathname === "/agents"`),
											"returned to the Agent catalog",
										)
										await reopenEditor()
									}
									const draftFields = () =>
										evaluate<Array<string>>(
											`["#agent-name", "#agent-model", "#agent-system", "#agent-model-effort"].map(selector => document.querySelector(selector).value)`,
										)
									await closeAndReopen("Cancel")
									expect(await draftFields()).toEqual(["", "", "", ""])
									await fill("#agent-name", name)
									await click("Create and test")
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.matches("#agent-model:invalid") === true`,
											),
										"focus on the missing model before saving for a test",
									)
									await fill("#agent-model", model)
									await fill("#agent-system", instructions)
									await chooseOption("#agent-model-effort", "medium")
									await viewport(390)
									await closeAndReopen("Keep draft and close")
									expect(await draftFields()).toEqual([name, model, instructions, "medium"])
									expect((await until(editorLayout, "the restored phone editor")).overflow).toBe(
										false,
									)
									await viewport(1440)
									await click("Discard draft")
									await openDashboardLink(evaluate, "/environments")
									await until(
										() =>
											evaluate<boolean>(
												`location.pathname === "/environments" && !document.querySelector("#agent-name")`,
											),
										"Environments replaced the editor",
									)
									await openDashboardLink(evaluate, "/agents")
									await reopenEditor()
									expect(await draftFields()).toEqual(["", "", "", ""])
									expect(agentCreateRequests).toBe(0)
									expect((await owner.agents.list()).data).toEqual([])
									await fill("#agent-name", name)
									await fill("#agent-model", model)
									await fill("#agent-system", instructions)
									await chooseOption("#agent-model-effort", "medium")
									await click("Add server")
									await fill('input[id^="agent-server-"][id$="-name"]', "catalog")
									await fill('input[id^="agent-server-"][id$="-url"]', server)
									await click("Preview connected tools")
									await chooseOption('select[id$="-preview-vault"]', vault.id)
									await chooseOption('select[id$="-preview-credential"]', account.id)
									await click("Use for test session")
									await until(
										() =>
											evaluate<boolean>(`
										document.querySelector('main')?.innerText.includes('Test account · Catalog access · Catalog account') === true
									`),
										"the deliberately selected test account",
									)
									await evaluate(`document.querySelector('#agent-replies-only').click()`)
									holdAgentCreate = true
									try {
										await click("Create and test")
										await until(() => agentCreateRequests === 1, "the pending Agent save")
										expect(
											await evaluate<boolean>(`
											[...document.querySelectorAll('main button')].some(button =>
												button.textContent.trim() === 'Keep draft and close' && button.disabled
											)
										`),
										).toBe(true)
									} finally {
										releaseAgentCreate.resolve()
									}
									const first = await setup()
									expect(agentCreateRequests).toBe(1)
									const { id } = first
									expect(first).toEqual({ id, version: "1", accounts: false })
									expect(await owner.agents.retrieve(id, { version: 1 })).toMatchObject({
										id,
										name,
										system: instructions,
										model: { id: model, effort: "medium" },
										replies_only: true,
										mcp_servers: [{ name: "catalog", url: server }],
									})
									expect((await owner.sessions.list()).data).toEqual([])

									await send("Page.navigate", { url: `${origin}/agents/${id}` })
									await click("Edit")
									await click("YAML")
									const savedSource = await until(
										() =>
											evaluate<string | null>(
												"document.querySelector('#agent-definition')?.value ?? null",
											),
										"the saved Agent definition",
									)
									expect(savedSource).toContain("effort: medium")
									await fill(
										"#agent-definition",
										savedSource.replace("effort: medium", "effort: high") +
											"\nturn_timeout_seconds: 60\n",
									)
									await click("Form")
									expect(
										await until(
											() =>
												evaluate<string | null>(
													"document.querySelector('#agent-model-effort')?.value ?? null",
												),
											"the reasoning effort from the edited YAML",
										),
									).toBe("high")
									await fill("#agent-system", revised)
									await click("Save and test")
									expect(await setup()).toEqual({ id, version: "2", accounts: false })
									expect(await owner.agents.retrieve(id, { version: 2 })).toMatchObject({
										model: { id: model, effort: "high" },
										turn_timeout_seconds: 60,
									})
									await owner.agents.update(id, {
										version: 2,
										model: { id: model, effort: null },
										system: "The latest version checks publication dates.",
									})
									const latest = await owner.agents.retrieve(id)
									expect(latest.version).toBe(3)
									expect(latest.model.effort).toBeUndefined()
									expect((await owner.sessions.list()).data).toEqual([])

									await fill("#session-task", task)
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
									const revisionPath = `/agents/${id}?version=2`
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const link = Array.from(document.querySelectorAll("main a[target='_blank']"))
													.find(node => node.getAttribute("href") === ${JSON.stringify(revisionPath)}
														&& node.textContent.trim() === ${JSON.stringify(`${name} v2`)});
												if (!link) return false;
												const task = document.querySelector('#session-task');
												if (link.getBoundingClientRect().bottom > task.getBoundingClientRect().top) return false;
												link.click(); return true;
											})()`),
										"the exact saved Agent revision link above the task",
										5000,
									)
									const revision = await browser.waitForTab(origin + revisionPath)
									await until(
										() =>
											revision.evaluate<boolean>(`document.querySelector('h1')?.textContent.trim() === ${JSON.stringify(name)}
												&& document.querySelector('main')?.innerText.includes(${JSON.stringify(revised)})
												&& document.querySelector('[aria-label="Runtime"]')?.innerText.includes('Reasoning effort')
								&& document.querySelector('[aria-label="Runtime"]')?.innerText.includes('High')
								&& window.opener === null`),
										"the exact saved instructions in a separate tab",
									)
									expect(
										await evaluate<string>("document.querySelector('#session-task').value"),
									).toBe(task)
									expect(
										await evaluate<number>("document.documentElement.scrollWidth"),
									).toBeLessThanOrEqual(390)
									expect((await owner.sessions.list()).data).toEqual([])
									await click("Start session")
									const sessionId = await until(
										() =>
											evaluate<string | null>(`
								location.pathname.startsWith('/sessions/sess_') ? location.pathname.split('/').at(-1) : null
							`),
										"the created test Session",
									)
									await until(
										() =>
											evaluate<boolean>(`
								document.querySelector('[aria-label="Session transcript"]')?.innerText.includes(${JSON.stringify(`Echo: ${task}`)}) === true
							`),
										"the test reply in Chrome",
									)
									expect((await owner.sessions.list()).data.map(({ id }) => id)).toEqual([
										sessionId,
									])
									expect(await owner.sessions.retrieve(sessionId)).toMatchObject({
										environment_id: environment.id,
										agent: {
											id,
											version: 2,
											system: revised,
											model: { id: model, effort: "high" },
										},
									})
									const reply = await until(async () => {
										const { data } = await owner.sessions.events.list(sessionId)
										if (
											!data.some(
												(event) => event.type === "session.status_idle" && event.turn === 1,
											)
										) {
											return null
										}
										return data.find((event) => event.type === "agent.message")
									}, "the committed first test reply")
									expect(reply).toMatchObject({
										content: [{ type: "text", text: `Echo: ${task}` }],
									})
								}),
							TEST_API_KEY,
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"recovers malformed Agent and test-account links without losing the Session workspace",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await owner.agents.create({
							name: "Reading list assistant",
							model: "gpt-4o-mini",
							system: "Summarize the reading list.",
						})
						await owner.agents.update(agent.id, {
							version: agent.version,
							system: "Review the source references.",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						await owner.environments.create({ name: "Other room" })
						const memory = await owner.memoryStores.create({ name: "Reading notes" })
						const workspace = { environment: environment.id, memory_store: memory.id }
						const pin = { agent: agent.id, agent_version: String(agent.version) }
						const href = (search: Record<string, string>) =>
							`/sessions/new?${new URLSearchParams(search)}`
						let starts = 0
						const forward: typeof fetch = (input, init) => {
							const request = new Request(input, init)
							if (request.method === "POST" && new URL(request.url).pathname === "/v1/sessions") {
								starts++
							}
							return apiFetch(request)
						}
						await withDashboard(
							forward,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const click = (tag: "button" | "a", label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main ${tag}')].some(element => {
									if (element.disabled || element.textContent.trim() !== ${JSON.stringify(label)}) return false
									element.click()
									return true
								})`),
											label,
										)
									const blocked = (message: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.querySelector('main [role="alert"]')?.textContent.includes(${JSON.stringify(message)}) === true && document.getElementById('create-session') === null`,
												),
											"the broken handoff to block Session creation",
										)
									const openWorkspace = (search: Record<string, string>) =>
										until(
											() =>
												evaluate<boolean>(`(() => {
									const query = Object.fromEntries(new URLSearchParams(location.search))
									const expected = ${JSON.stringify(search)}
									return location.pathname === '/sessions/new' &&
										Object.keys(query).length === Object.keys(expected).length &&
										Object.entries(expected).every(([key, value]) => query[key] === value) &&
										document.querySelector('#workspace-environment')?.value === ${JSON.stringify(environment.id)} &&
										!!document.getElementById('create-session')
								})()`),
											"the recovered Session draft and exact Environment",
										)
									const invalidAccounts = { mcp_accounts: '[{"server":"catalog"}]' }
									await send("Page.navigate", {
										url:
											origin +
											href({ ...workspace, ...pin, agent_version: "0", ...invalidAccounts }),
									})
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("button", "Sign in")
									await blocked("This link does not specify a valid Agent version.")
									await click("a", "Open session setup")
									await openWorkspace(workspace)
									expect(starts).toBe(0)

									const unpinned = JSON.stringify([
										{
											server: "catalog",
											vault_id: "vault_fixture",
											credential_id: "credential_fixture",
										},
									])
									await send("Page.navigate", {
										url: origin + href({ ...workspace, mcp_accounts: unpinned }),
									})
									await blocked("Linked test accounts require a saved Agent version.")
									await click("a", "Continue without linked accounts")
									await openWorkspace(workspace)
									expect(starts).toBe(0)

									await send("Page.navigate", {
										url: origin + href({ ...workspace, ...pin, ...invalidAccounts }),
									})
									await blocked("This link contains invalid test accounts.")
									await click("a", "Continue without linked accounts")
									await openWorkspace({ ...workspace, ...pin })
									expect(starts).toBe(0)
									const task = "Read the saved reading notes."
									await evaluate(`document.getElementById('session-task').focus()`)
									await send("Input.insertText", { text: task })
									await click("button", "Start session")
									const saved = await until(
										async () => (await owner.sessions.list()).data[0],
										"the explicitly started Session",
									)
									expect(starts).toBe(1)
									expect(await owner.sessions.retrieve(saved.id)).toMatchObject({
										agent: { id: agent.id, version: agent.version, system: agent.system },
										environment_id: environment.id,
										resources: [
											{ type: "memory_store", memory_store_id: memory.id, access: "read_only" },
										],
										mcp_server_credentials: [],
									})
									const message = await until(
										async () =>
											(await owner.sessions.events.list(saved.id, { types: ["user.message"] }))
												.data[0],
										"the recovered draft's initial message",
									)
									expect(message).toMatchObject({ content: [{ type: "text", text: task }] })
								}),
							TEST_API_KEY,
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"keeps a Session draft and recovers its original create after signing in again",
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
					try {
						const title = "River catalog review"
						const prompt = "Find the newest guide to the river."
						const agent = await owner.agents.create({ name: "Catalog helper", model })
						const environment = await owner.environments.create({ name: "Reading room" })
						await owner.agents.create({ name: "Shelf helper", model })
						await owner.environments.create({ name: "Archive room" })
						const writes: Array<{ key: string; body: unknown }> = []
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/sessions") {
								return apiFetch(request)
							}
							const key = request.headers.get("idempotency-key")
							assert.ok(key)
							writes.push({ key, body: await request.clone().json() })
							const response = await apiFetch(request)
							if (request.headers.get("authorization") === null) {
								expect(response.status).toBe(401)
							}
							if (writes.length > 1) {
								return response
							}
							expect(response.ok).toBe(true)
							return Response.json(
								{ error: { type: "upstream_error", message: "The response was lost." } },
								{ status: 503 },
							)
						}
						const savedSessions = async () => (await owner.sessions.list()).data
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 760,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
										if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled) return false
										button.click()
										return true
									})`),
										label,
									)
								const fill = async (selector: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
										const field = document.querySelector(${JSON.stringify(selector)})
										field?.focus()
										return !!field && field === document.activeElement
									})()`),
										selector,
									)
									await send("Input.insertText", { text: value })
								}
								await send("Page.navigate", { url: origin + "/sessions/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								const page = await evaluate<number>("performance.timeOrigin")
								await until(
									() =>
										evaluate<boolean>(
											"location.pathname === '/sessions/new' && !!document.querySelector('#session-start-hint')",
										),
									"the signed-in Session draft",
								)
								const draftUrl = await evaluate<string>("location.href")
								const pickRequired = async (kind: string, label: string, id: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const link = document.querySelector('#session-start-hint button');
											const submit = link?.closest('[role="status"]')?.parentElement.querySelector('button[type="submit"]');
											const bounds = link?.getBoundingClientRect();
											if (!submit?.disabled || link?.textContent.trim() !== ${JSON.stringify(label)} || !bounds ||
												bounds.top < 0 || bounds.bottom > innerHeight || bounds.left < 0 || bounds.right > innerWidth) return false;
											link.click(); return true;
										})()`),
										`${label} beside the disabled start action`,
									)
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const field = document.activeElement;
											const id = ${JSON.stringify(id)};
											if (field?.id !== 'workspace-${kind}' || ![...field.options].some(option => option.value === id)) return false;
											field.value = id;
											field.dispatchEvent(new Event('change', { bubbles: true })); return true;
										})()`),
										`focus on the ${kind} selector`,
									)
								}
								await pickRequired("agent", "Choose an Agent", agent.id)
								await pickRequired("environment", "Choose an environment", environment.id)
								expect(await evaluate<string>("location.href")).toBe(draftUrl)
								expect(writes).toHaveLength(0)
								await openSessionOptions(evaluate)
								await fill("#session-title", title)
								await fill("#session-task", prompt)
								await click("Start session")
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('main').innerText.includes('The response was lost.')",
										),
									"the uncertain create",
								)
								const saved = await until(
									async () => (await savedSessions())[0],
									"the committed first Session",
								)
								expect(writes).toHaveLength(1)

								await evaluate(
									"fetch('/auth/sign-out', { method: 'POST' }).then(response => response.status)",
								)
								expect(
									await evaluate("fetch('/auth/session').then(response => response.status)"),
								).toBe(401)
								await click("Start session")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === '/sessions/new' && !!document.querySelector('input[name="key"]')`,
										),
									"sign-in on the same Session draft",
									10_000,
								)
								await fill('input[name="key"]', TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('#session-title')?.value === ${JSON.stringify(title)} &&
												document.querySelector('#session-task')?.value === ${JSON.stringify(prompt)} &&
												document.activeElement?.textContent.trim() === 'Start session'`),
									"the exact restored draft with focus on Start session",
								)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(page)
								expect(
									await evaluate("fetch('/auth/session').then(response => response.status)"),
								).toBe(204)
								expect(writes).toEqual([writes[0], writes[0]])
								await click("Start session")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/sessions/" + saved.id)}`,
										),
									"the original Session after retry",
								)
								expect(writes).toEqual([writes[0], writes[0], writes[0]])
								expect((await savedSessions()).map(({ id }) => id)).toEqual([saved.id])
								expect(await owner.sessions.retrieve(saved.id)).toMatchObject({
									title,
									agent: { id: agent.id, version: agent.version },
									environment_id: environment.id,
								})
								const { data } = await owner.sessions.events.list(saved.id)
								expect(data.filter((event) => event.type === "user.message")).toMatchObject([
									{ content: [{ type: "text", text: prompt }] },
								])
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

it.skipIf(!required && !chrome)(
	"opens the exact numbered revision from Agent history even when a newer version is saved",
	{ timeout: 65_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const original = await owner.agents.create({
							name: "Reading room assistant",
							model: "gpt-4o-mini",
							system: "List the current holdings.",
						})
						const reviewed = await owner.agents.update(original.id, {
							version: original.version,
							system: "Describe the changes to the reading list.",
						})
						const intermediate = await owner.agents.update(original.id, {
							version: reviewed.version,
							system: "Check which titles are duplicates.",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const detail = `/agents/${original.id}`
						const inHistory = (version?: number) =>
							`${detail}${version === undefined ? "?" : `?version=${version}&`}view=versions`
						const revision = inHistory(reviewed.version)
						const otherAgent = await owner.agents.create({
							name: "Meeting notes helper",
							model: "gpt-4o-mini",
						})
						const releaseAgent = Promise.withResolvers<void>()
						let holdAgent = false
						let heldRevision = false
						let laterAgents: Array<{ id: string; version: number }> = []
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (url.pathname === `/v1${detail}/versions`) {
								url.searchParams.set("limit", "2")
								return apiFetch(new Request(url, request))
							}
							if (holdAgent && url.pathname === `/v1${detail}`) {
								heldRevision ||= url.searchParams.get("version") === String(reviewed.version)
								await releaseAgent.promise
							}
							if (holdAgent && url.pathname === "/v1/agents") {
								url.searchParams.set("limit", "1")
								const response = await apiFetch(new Request(url, request))
								if (response.ok && url.searchParams.has("page")) {
									const { data } = (await response.clone().json()) as { data: typeof laterAgents }
									laterAgents = data
								}
								return response
							}
							return apiFetch(request)
						}
						await withDashboard(
							dashboardFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const click = (tag: "a" | "button", label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main ${tag}')].some(control => {
									if (control.disabled || !control.getClientRects().length || control.textContent.trim() !== ${JSON.stringify(label)}) return false;
									control.click(); return true;
								})`),
											label,
										)
									const view = (path: string, text: string) =>
										until(
											() =>
												evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(path)} &&
									document.querySelector('main')?.innerText.includes(${JSON.stringify(text)}) === true`),
											`${text} at ${path}`,
										)
									await send("Page.navigate", {
										url: `${origin}${detail}?version=${original.version}`,
									})
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("button", "Sign in")
									await click("button", "Version history")
									await click("button", "Older versions")
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('section[aria-label="Agent version history"] li a')]
											.some(link => link.textContent === 'Version ${original.version}')`),
										"the original revision on the second page of history",
									)
									const label = `Version ${reviewed.version}`
									await until(
										() =>
											evaluate<boolean>(`(() => {
								const link = [...document.querySelectorAll('section[aria-label="Agent version history"] a')]
									.find(item => item.textContent === ${JSON.stringify(label)});
								if (!link) return false;
								link.focus();
								return document.activeElement === link;
							})()`),
										"keyboard focus on the displayed numbered revision",
									)
									const latest = await owner.agents.update(original.id, {
										version: intermediate.version,
										system: "Verify the publication dates instead.",
									})
									expect((await owner.agents.retrieve(original.id)).version).toBe(latest.version)
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: "Enter",
										code: "Enter",
										windowsVirtualKeyCode: 13,
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: "Enter",
										code: "Enter",
										windowsVirtualKeyCode: 13,
									})
									assert.ok(reviewed.system && latest.system)
									await view(revision, reviewed.system)
									await view(revision, "Read-only revision")
									const currentVersion = (version: number) =>
										until(
											() =>
												evaluate<boolean>(`(() => {
											const selected = document.querySelector('section[aria-label="Agent version history"] [aria-current="page"]');
											return selected === document.activeElement && selected.textContent.trim().replace(' (current)', '') === 'Version ${version}';
										})()`),
											`keyboard focus on version ${version} in the still-open history`,
										)
									await currentVersion(reviewed.version)
									assert.ok(original.system)
									await click("a", `Version ${original.version}`)
									await view(inHistory(original.version), original.system)
									await currentVersion(original.version)
									await evaluate("history.back()")
									await view(revision, reviewed.system)
									await currentVersion(reviewed.version)
									await click("a", "View current agent")
									await view(inHistory(), latest.system)
									await currentVersion(latest.version)
									await evaluate("history.back()")
									await view(revision, reviewed.system)
									await currentVersion(reviewed.version)
									await click("a", "Start session")
									const setup = `/sessions/new?agent=${original.id}&agent_version=${reviewed.version}`
									await view(setup, "New session")
									holdAgent = true
									try {
										await send("Page.reload")
										await view(setup, "New session")
										await until(
											() =>
												heldRevision &&
												evaluate<boolean>(`[...document.querySelectorAll('#workspace-agent option')]
													.some(option => option.value === ${JSON.stringify(otherAgent.id)})`),
											"the first catalog page while the saved Agent is still being checked",
										)
										const pending = await evaluate<{
											text: string
											busy: string | null
											label: string
										}>(`({
											text: document.querySelector('main').innerText,
											busy: document.querySelector('#workspace-agent').getAttribute('aria-busy'),
											label: document.querySelector('#workspace-agent').selectedOptions[0].textContent.trim()
										})`)
										expect(pending.text).not.toContain("The selected agent is no longer available.")
										expect(pending.busy).toBe("true")
										expect(pending.label).toBe("Checking agent…")
										await click("button", "Load more agents")
										await until(
											() =>
												laterAgents.some(
													({ id, version }) => id === original.id && version === latest.version,
												) &&
												evaluate<boolean>(`![...document.querySelectorAll('main button')]
													.some(button => button.textContent.trim() === 'Load more agents')`),
											"the catalog page containing the newer Agent revision while the saved revision is still held",
										)
										expect(
											await evaluate<string>(
												`document.querySelector('#workspace-agent').selectedOptions[0].textContent.trim()`,
											),
										).toBe("Checking agent…")
									} finally {
										releaseAgent.resolve()
									}
									const agentLabel = `${reviewed.name} v${reviewed.version} (${reviewed.model.id})`
									await until(
										() =>
											evaluate<boolean>(`document.querySelector('#workspace-agent').selectedOptions[0]?.textContent.trim() === ${JSON.stringify(agentLabel)} &&
												document.querySelector('#workspace-agent').getAttribute('aria-busy') === null`),
										"the checked name and version of the Agent in the picker",
									)
									expect((await owner.sessions.list()).data).toEqual([])
									await click("button", "Start session")
									const saved = await until(
										async () => (await owner.sessions.list()).data[0],
										"the started Session",
									)
									expect(await owner.sessions.retrieve(saved.id)).toMatchObject({
										agent: { id: original.id, version: reviewed.version, system: reviewed.system },
										environment_id: environment.id,
									})
								}),
							TEST_API_KEY,
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"shares an exact saved Agent comparison from a Session’s pinned configuration",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the Agent comparison.")
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const nextModel = "browser-journey-updated-model"
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, (id) => id === model || id === nextModel),
					)
					yield* Effect.promise(async () => {
						const client = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const tool = {
								type: "custom" as const,
								name: "report",
								description: "Create a report",
								input_schema: { type: "object" },
							}
							const agent = await client.agents.create({
								name: "Weekly review agent",
								model,
								system: "Write a short report.",
								tools: [tool],
							})
							const environment = await client.environments.create({ name: "Weekly review" })
							const session = await client.sessions.create({
								agent: { type: "agent", id: agent.id, version: agent.version },
								environment_id: environment.id,
							})
							const second = await client.agents.update(agent.id, {
								version: agent.version,
								model: nextModel,
								system: "Write a detailed report.",
								tools: [{ ...tool, name: "detailed_report" }],
							})
							const reads: Array<string | null> = []
							const writes: Array<string> = []
							const versionPages: Array<string | null> = []
							let rejectSecondRead = true
							await withDashboard(
								async (input, init) => {
									const request = new Request(input, init)
									const url = new URL(request.url)
									if (url.pathname === `/v1/agents/${agent.id}/versions`) {
										versionPages.push(url.searchParams.get("page"))
										url.searchParams.set("limit", "1")
										return apiFetch(new Request(url, request))
									}
									if (url.pathname === "/v1/agents/" + agent.id) {
										if (request.method === "GET") {
											const version = url.searchParams.get("version")
											reads.push(version)
											if (version === String(second.version) && rejectSecondRead) {
												rejectSecondRead = false
												return Response.json(
													{
														error: {
															type: "service_unavailable",
															message: "Saved version temporarily unavailable.",
														},
													},
													{ status: 503 },
												)
											}
										} else {
											writes.push(request.method)
										}
									}
									return apiFetch(request)
								},
								(origin) =>
									withChrome(chrome, async ({ send, evaluate }) => {
										await send("Page.addScriptToEvaluateOnNewDocument", {
											source: `Object.defineProperty(navigator, 'clipboard', { value: {
												writeText(text) { window.copiedComparison = text; return Promise.resolve() },
											} });`,
										})
										const click = (tag: "a" | "button", label: string) =>
											until(
												() =>
													evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(tag)})].some(control => {
													if (control.textContent.trim() !== ${JSON.stringify(label)} || control.disabled) return false;
													control.click();
													return true;
												})`),
												label,
											)
										const choose = (version: number | "") =>
											until(
												() =>
													evaluate<boolean>(`(() => {
													const select = document.querySelector('#compare-agent-version');
													if (!select || ![...select.options].some(option => option.value === "${version}")) return false;
													select.value = "${version}";
													select.dispatchEvent(new Event('change', { bubbles: true }));
													return true;
												})()`),
												version === ""
													? "clearing the comparison"
													: `Version ${version} as a comparison target`,
											)
										const comparison = async () =>
											until(
												() =>
													evaluate<Array<Array<string>> | undefined>(`(() => {
													const table = document.querySelector('table[aria-label="Agent version comparison"]');
													return table && [...table.rows].map(row => [...row.cells].map(cell => cell.innerText.trim()));
												})()`),
												"the saved version comparison table",
											)
										await send("Page.navigate", { url: origin + `/sessions/${session.id}` })
										await enterDashboardKey({ send, evaluate }, TEST_API_KEY)
										await click("button", "Sign in")
										await click("a", `${agent.name} v${agent.version}`)
										await click("button", "Version history")
										expect(reads).toEqual(["1"])
										await choose(second.version)
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('main')?.innerText.includes('Saved version temporarily unavailable.')`,
												),
											"the second version’s failed read",
										)
										await click("button", "Try again")
										const expected = [
											["Setting", "Version 1", "Version 2"],
											["System prompt", agent.system, second.system],
											["Model", agent.model.id, second.model.id],
											["Tools", "report", "detailed_report"],
										]
										expect(await comparison()).toEqual(expected)
										const disclosedTools = await evaluate(`[...document.querySelectorAll(
											'table[aria-label="Agent version comparison"] details'
										)].map(details => {
											details.querySelector('summary').click();
											return details.open && JSON.parse(details.querySelector('pre').innerText);
										})`)
										expect(disclosedTools).toEqual([agent.tools, second.tools])
										await evaluate(`document.querySelectorAll(
											'table[aria-label="Agent version comparison"] details[open] summary'
										).forEach(summary => summary.click())`)
										const query = `?version=${agent.version}&compare=${second.version}`
										expect(await evaluate<string>("location.search")).toBe(query)
										await click("button", "Copy link")
										const copied = await until(
											() => evaluate<string | undefined>("window.copiedComparison"),
											"the copied comparison link",
										)
										expect(copied).toBe(`${origin}/agents/${agent.id}${query}`)
										expect(reads.filter((version) => version === "2")).toHaveLength(2)
										expect(reads.every((version) => version === "1" || version === "2")).toBe(true)
										await evaluate("history.back()")
										await until(
											() =>
												evaluate<boolean>(`location.search === "?version=1&view=versions" &&
													!document.querySelector('table[aria-label="Agent version comparison"]')`),
											"the original revision without a comparison",
										)
										await evaluate("history.forward()")
										expect(await comparison()).toEqual(expected)

										await client.agents.update(agent.id, {
											version: second.version,
											system: "This newer version is outside the comparison.",
										})
										await client.agents.archive(agent.id)
										expect(await comparison()).toEqual(expected)
										versionPages.length = 0
										await send("Network.clearBrowserCookies")
										await send("Page.navigate", { url: copied })
										await until(
											() =>
												evaluate<boolean>(`location.pathname === "/sign-in" &&
												new URLSearchParams(location.search).get("redirect") === ${JSON.stringify(`/agents/${agent.id}${query}`)}`),
											"sign-in preserving both pinned revisions",
										)
										await enterDashboardKey({ send, evaluate }, TEST_API_KEY)
										await click("button", "Sign in")
										expect(await comparison()).toEqual(expected)
										await until(() => versionPages.length > 0, "the first version history page")
										expect(versionPages).toEqual([null])
										const selected = await evaluate<string>(
											"document.querySelector('#compare-agent-version').selectedOptions[0].textContent.trim()",
										)
										expect(selected).toBe(`Version ${second.version}`)
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 850,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const table = document.querySelector('table[aria-label="Agent version comparison"]')
												const header = table?.querySelector('thead th')
												if (!header || innerWidth !== 390) return false
												const label = document.createRange()
												label.selectNodeContents(header)
												return label.getClientRects().length === 1 && table.getBoundingClientRect().right <= innerWidth
											})()`),
											"an intact Setting label and comparison table within the narrow viewport",
										)
										await choose("")
										await until(
											() =>
												evaluate<boolean>(`location.search === "?version=1&view=versions" &&
												document.querySelector('#compare-agent-version')?.value === "" &&
												!document.querySelector('table[aria-label="Agent version comparison"]')`),
											"the cleared comparison with version history still open",
										)
										expect(writes).toEqual([])
										expect(reads.every((version) => version === "1" || version === "2")).toBe(true)
									}),
							)
						} finally {
							await client.close()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"restores valid Agent YAML and recovers its committed create after a lost reply in Chrome",
	{
		timeout: 60_000,
		tags: ["acceptance"],
	},
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the Agent recovery journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				let selectedModel: string | undefined
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(
						IsSupportedAgentModel,
						(id) => id === model || id === selectedModel,
					),
				)
				yield* Effect.promise(async () => {
					const title = "Reading list helper"
					const system = "Keep the original title spelling."
					const metadata = { project: "reading-list" }
					const source = [
						"# Reading list configuration",
						`name: ${title}`,
						"replies_only: true",
						`model: ${model}`,
						`system: ${system}`,
						`metadata: ${JSON.stringify(metadata)}`,
					].join("\n")
					const lost = "The Agent create reply was lost."
					const requests: Array<{ key: string | null; body: unknown }> = []
					let committed: string | undefined
					let savedDraft: unknown
					let selectedHarness: string | undefined
					const dashboardFetch: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						if (
							committed &&
							request.method === "POST" &&
							new URL(request.url).pathname === "/v1/agents/" + committed &&
							savedDraft === undefined
						) {
							const response = await apiFetch(request)
							savedDraft = await response.clone().json()
							return response
						}
						if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/agents") {
							return apiFetch(request)
						}
						requests.push({
							key: request.headers.get("idempotency-key"),
							body: await request.clone().json(),
						})
						const result = await apiFetch(request)
						if (requests.length !== 1) {
							return result
						}
						expect(result.ok).toBe(true)
						committed = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
							await result.json(),
						).id
						return Response.json(
							{ error: { type: "upstream_error", message: lost } },
							{ status: 502 },
						)
					}
					await withDashboard(dashboardFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							const click = (label: string) =>
								until(
									() =>
										evaluate<boolean>(`
							Array.from(document.querySelectorAll("button")).some(button => {
								if (button.textContent.trim() !== ${JSON.stringify(label)} || button.disabled) return false
								button.click()
								return true
							})
						`),
									label,
								)
							const fill = async (id: string, value: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
								const field = document.getElementById(${JSON.stringify(id)})
								if (!field || field.disabled) return false
								field.focus()
								field.select()
								return document.activeElement === field
							})()`),
									id,
								)
								if (value === "") {
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: "Backspace",
										windowsVirtualKeyCode: 8,
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: "Backspace",
										windowsVirtualKeyCode: 8,
									})
								} else {
									await send("Input.insertText", { text: value })
								}
							}
							await send("Page.navigate", { url: origin + "/agents/new" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await fill("agent-name", title)
							await fill("agent-model", model)
							await click("YAML")
							await fill("agent-definition", source)
							const buttonEnabled = (label: string) =>
								evaluate<boolean>(`
									Array.from(document.querySelectorAll("button")).some(button =>
										button.textContent.trim() === ${JSON.stringify(label)} && !button.disabled)
								`)
							await until(() => buttonEnabled("Form"), "the valid YAML draft")
							await send("Page.bringToFront")
							await send("Browser.grantPermissions", {
								origin,
								permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
							})
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const copy = document.querySelector('button[aria-label="Copy draft definition"]');
										if (!copy || !copy.getClientRects().length) return false;
										copy.click();
										return true;
									})()`),
								"the unsaved Agent definition's copy action",
								3000,
							)
							await until(
								() =>
									evaluate<boolean>(
										`navigator.clipboard.readText().then(text => text === ${JSON.stringify(source)})`,
									),
								"the exact draft, including its comment, in Chrome’s clipboard",
							)
							const invalid = source.replace(title, "Discarded name") + "\nunknown_field: true"
							await fill("agent-definition", invalid)
							await until(
								() =>
									evaluate<boolean>(`
									document.getElementById("agent-definition")?.getAttribute("aria-invalid") === "true"
									&& document.body.innerText.includes("unknown_field")
								`),
								"the YAML validation error",
							)
							expect(
								await evaluate<boolean>(
									`document.querySelector('button[aria-label="Copy draft definition"], button[aria-label="Copied"]') === null`,
								),
							).toBe(true)
							expect(await buttonEnabled("Create agent")).toBe(false)
							expect(
								await evaluate<string>('document.getElementById("agent-definition").value'),
							).toBe(invalid)
							expect(requests).toHaveLength(0)
							await openDashboardLink(evaluate, "/environments")
							await until(
								() =>
									evaluate<boolean>(
										`location.pathname === "/environments" && !document.getElementById("agent-definition")`,
									),
								"the unsaved YAML editor was left",
							)
							await openDashboardLink(evaluate, "/agents")
							await openDashboardLink(evaluate, "/agents/new")
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById("agent-definition")?.getAttribute("aria-invalid") === "true"`,
									),
								"the reopened YAML correction",
							)
							expect(
								await evaluate<string>('document.getElementById("agent-definition").value'),
							).toBe(invalid)
							expect(await buttonEnabled("Create agent")).toBe(false)
							await click("Discard invalid YAML")
							await until(
								() => evaluate<boolean>('document.activeElement?.id === "agent-name"'),
								"focus on the restored Agent form",
							)
							expect(await evaluate<string>('document.getElementById("agent-name").value')).toBe(
								title,
							)
							expect(await evaluate<string>('document.getElementById("agent-system").value')).toBe(
								system,
							)
							await click("YAML")
							await until(
								() =>
									evaluate<boolean>(`
										document.getElementById("agent-definition")?.value === ${JSON.stringify(source)}
									`),
								"the previous valid YAML including its comments",
							)
							await click("Form")
							const repliesOnly = 'document.getElementById("agent-replies-only")'
							await until(
								() => evaluate<boolean>(`${repliesOnly}?.checked === true`),
								"the Replies only checkbox",
							)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: true,
							})
							const repliesOnlyLayout = await evaluate<string | null>(`(() => {
								const input = ${repliesOnly};
								const label = input.labels[0];
								const text = document.createRange();
								text.selectNodeContents([...label.childNodes].find(
									node => node.textContent.trim() === "Replies only"
								));
								const control = input.getBoundingClientRect();
								const caption = text.getBoundingClientRect();
								if (control.right > caption.left || control.top >= caption.bottom ||
									control.bottom <= caption.top || label.getBoundingClientRect().height < 24) {
									return "the checkbox should sit next to its tap label";
								}
								const hint = document.getElementById(input.getAttribute("aria-describedby"));
								return hint?.textContent.includes("Tool settings stay saved.") ? null : "missing help";
							})()`)
							expect(repliesOnlyLayout).toBeNull()
							await evaluate(`${repliesOnly}.labels[0].click()`)
							await until(
								() => evaluate<boolean>(`${repliesOnly}?.checked === false`),
								"Replies only turned off in the draft",
							)
							await evaluate(`${repliesOnly}.labels[0].click()`)
							await send("Emulation.clearDeviceMetricsOverride")
							const selectHarness = (harness: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
											const select = document.getElementById("agent-harness")
											const option = [...select.options].find(({ value }) => value === ${JSON.stringify(harness)})
											if (!option || option.disabled) return false
											select.value = option.value
											select.dispatchEvent(new Event("change", { bubbles: true }))
											return true
										})()`),
									`a selectable ${harness} harness`,
								)
							selectedHarness = "pi"
							await selectHarness(selectedHarness)
							await fill("agent-model", "")
							selectedModel = await until(
								() =>
									evaluate<string | undefined>(
										'document.querySelector("#agent-model-suggestions option")?.value || undefined',
									),
								"a model offered for the selected harness",
							)
							await fill("agent-model", selectedModel)
							await click("YAML")
							await until(
								() =>
									evaluate<boolean>(
										'document.getElementById("agent-definition")?.value.includes("replies_only: true")',
									),
								"the Replies only setting in regenerated YAML",
							)
							await click("Form")
							await click("Create agent")
							await until(
								() =>
									evaluate<boolean>(`
							location.pathname === "/agents/new" && document.body.innerText.includes(${JSON.stringify(lost)})
						`),
								"a failed reply and the still-open Agent draft",
							)
							expect(await evaluate<string>(`document.getElementById("agent-name").value`)).toBe(
								title,
							)
							assert.ok(committed)
							await click("Create agent")
							await until(
								() =>
									evaluate<boolean>(`
							location.pathname.startsWith("/agents/agent_") && document.querySelector("h1")?.textContent === ${JSON.stringify(title)}
						`),
								"the recovered Agent page",
							)
							expect(await evaluate<string>("location.pathname")).toBe("/agents/" + committed)
							await until(
								() =>
									evaluate<boolean>(
										'document.querySelector("main")?.innerText.includes("Replies only")',
									),
								"Replies only on the saved Agent page",
							)
							await click("YAML")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Agent YAML"] code')?.textContent.includes("replies_only: true")`,
									),
								"the Replies only setting on the saved agent",
							)
							await click("Edit")
							await until(
								() => evaluate<boolean>(`${repliesOnly}?.checked === true`),
								"the current version's Replies only setting",
							)
							await evaluate(`${repliesOnly}.click()`)
							const addSettings = async (settings: string) => {
								await click("YAML")
								const yaml = await until(
									() =>
										evaluate<string | null>(
											'document.getElementById("agent-definition")?.value ?? null',
										),
									"the current YAML",
								)
								await fill("agent-definition", yaml + "\n" + settings)
							}
							await addSettings("max_identical_tool_calls: 5")
							await click("Save draft")
							await until(
								() =>
									evaluate<boolean>(
										`${repliesOnly} === null && document.body.innerText.includes("Unpublished draft")`,
									),
								"the draft on the published agent",
							)
							await click("Edit")
							await until(
								() => evaluate<boolean>(`${repliesOnly}?.checked === true`),
								"the published version while the draft waits",
							)
							expect(savedDraft).toMatchObject({
								version: 1,
								draft: { changes: { max_identical_tool_calls: 5 } },
							})
							expect(savedDraft).not.toHaveProperty("max_identical_tool_calls")
							await click("Publish")
							await until(
								() =>
									evaluate<boolean>(
										`${repliesOnly} === null && !document.body.innerText.includes("Unpublished draft")`,
									),
								"the published draft",
							)
							await click("Edit")
							await until(
								() => evaluate<boolean>(`${repliesOnly}?.checked === false`),
								"the published setting",
							)
							await fill("agent-system", "New instructions")
							await click("Save new version")
							await until(
								() => evaluate<boolean>(`${repliesOnly} === null`),
								"the saved third version",
							)
							await click("Edit")
							await addSettings(
								"default_model_spend_limit_micro_usd: 500000\nturn_timeout_seconds: 60\nstream_idle_timeout_seconds: 30\nrequires_action_timeout_seconds: 120",
							)
							await click("Save new version")
							await until(
								() => evaluate<boolean>('!document.getElementById("agent-definition")'),
								"the YAML-only save",
							)
							await click("Edit")
							await until(
								() => evaluate<boolean>(`${repliesOnly}?.checked === false`),
								"the saved Form",
							)
							await click("Save new version")
							await until(() => evaluate<boolean>(`${repliesOnly} === null`), "an unchanged save")
						}),
					)
					expect(requests[0]?.key).toEqual(expect.any(String))
					expect(requests).toEqual([requests[0], requests[0]])
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						assert.ok(selectedModel)
						expect((await owner.agents.list()).data).toMatchObject([
							{
								id: committed,
								name: title,
								model: { id: selectedModel },
								system: "New instructions",
								metadata,
								version: 4,
							},
						])
						assert.ok(committed)
						assert.ok(selectedHarness)
						expect(await owner.agents.retrieve(committed, { version: 1 })).toMatchObject({
							harness: selectedHarness,
							replies_only: true,
						})
						expect(await owner.agents.retrieve(committed, { version: 2 })).toMatchObject({
							system,
							max_identical_tool_calls: 5,
							replies_only: false,
						})
						expect(await owner.agents.retrieve(committed, { version: 4 })).toMatchObject({
							default_model_spend_limit_micro_usd: 500_000,
							turn_timeout_seconds: 60,
							stream_idle_timeout_seconds: 30,
							requires_action_timeout_seconds: 120,
							max_identical_tool_calls: 5,
						})
						expect(await owner.agents.retrieve(committed)).toMatchObject({
							harness: selectedHarness,
							replies_only: false,
							draft: null,
						})
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"signs in in Chrome, resolves an agent edit conflict, starts and schedules a task and opens integration examples",
	{
		timeout: 75_000,
		tags: ["acceptance"],
	},
	async ({ task: test }) => {
		assert.ok(chrome, "Set CHROME_PATH to the Chrome executable for this verification.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const other = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const name = "Browser report agent"
						const draft = "My unsaved browser description"
						const originalSystem = "Keep titles exactly as supplied."
						const newerSystem = "Keep the teammate's latest instructions."
						const agent = await other.agents.create({
							name,
							model,
							system: originalSystem,
							subagents: { max_concurrent: 2 },
						})
						await other.agents.createProfile(agent.id, { name: "stable", version: 1 })
						await other.agents.createProfile(agent.id, { name: "preview", follow: "latest" })
						let pausedTranscript:
							| { readonly path: string; readonly release: Promise<void>; requested: boolean }
							| undefined
						let limitEnvironmentList = false
						let browserEnvironmentWrites = 0
						let failingEnvironment: string | undefined
						const environmentPages: Array<string | null> = []
						const versionPages: Array<string | null> = []
						let refuseOlderVersions = true
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (request.method === "POST" && url.pathname === "/v1/environments") {
								browserEnvironmentWrites += 1
							}
							if (request.method === "GET" && url.pathname === `/v1/agents/${agent.id}/versions`) {
								const cursor = url.searchParams.get("page")
								versionPages.push(cursor)
								if (cursor !== null && refuseOlderVersions) {
									refuseOlderVersions = false
									return Response.json(
										{
											error: {
												type: "service_unavailable",
												message: "Version history is temporarily unavailable.",
											},
										},
										{ status: 503 },
									)
								}
								url.searchParams.set("limit", "2")
								return apiFetch(new Request(url, request))
							}
							const queued = pausedTranscript
							if (queued !== undefined && url.pathname === queued.path) {
								queued.requested = true
								await queued.release
							}
							if (
								limitEnvironmentList &&
								request.method === "GET" &&
								url.pathname === "/v1/environments"
							) {
								environmentPages.push(url.searchParams.get("page"))
								url.searchParams.set("limit", "1")
								return apiFetch(new Request(url, request))
							}
							if (
								request.method === "GET" &&
								failingEnvironment !== undefined &&
								url.pathname === `/v1/environments/${failingEnvironment}`
							) {
								return Response.json(
									{
										error: {
											type: "service_unavailable",
											message: "Environment lookup is temporarily unavailable.",
										},
									},
									{ status: 503 },
								)
							}
							return apiFetch(request)
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser, version) => {
								const { evaluate, send } = browser
								const routes: Array<string> = []
								const view = async (path: string, text: string) => {
									await until(
										() =>
											evaluate<boolean>(
												"location.pathname === " +
													JSON.stringify(path) +
													" && document.body?.innerText.includes(" +
													JSON.stringify(text) +
													")",
											),
										path + " showing " + text,
									).catch(async (error: unknown) => {
										const snapshot = await evaluate<unknown>(`({
											path: location.pathname,
											ready: document.readyState,
											visible: document.querySelector("main")?.innerText.slice(0, 800)
												?? document.body?.innerText.slice(0, 800),
											requests: performance.getEntriesByType("resource").slice(-12).map(entry => ({
												path: new URL(entry.name).pathname, status: entry.responseStatus
											})),
										})`).catch(() => null)
										Object.assign(test.meta, { browserTimeout: { path, text, snapshot } })
										throw error
									})
									routes.push(path)
								}
								const click = (tag: "a" | "button", label: string) =>
									until(
										() =>
											evaluate<boolean>(
												"Array.from(document.querySelectorAll(" +
													JSON.stringify(tag) +
													")).some(element => { if (element.textContent.trim() !== " +
													JSON.stringify(label) +
													" || element.disabled) return false; element.click(); return true })",
											),
										label,
									)
								const fill = async (selector: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(
												"(() => { const field = document.querySelector(" +
													JSON.stringify(selector) +
													"); if (!field) return false; field.focus(); return true })()",
											),
										selector,
									)
									await send("Input.insertText", { text: value })
								}
								await send("Page.navigate", { url: origin + "/agents" })
								await view("/sign-in", "Sign in")
								await fill('input[name="key"]', TEST_API_KEY)
								await click("button", "Sign in")
								await view("/agents", name)
								await click("a", name)
								const detail = "/agents/" + agent.id
								await view(detail, "v1")
								await click("button", "Edit")
								await until(
									() =>
										evaluate<boolean>(
											"Array.from(document.querySelectorAll('label')).some(label => { if (label.textContent !== 'Description' || !label.control) return false; label.control.focus(); return true })",
										),
									"description editor",
								)
								await send("Input.insertText", { text: draft })
								await other.agents.update(agent.id, {
									version: 1,
									system: newerSystem,
									stream_idle_timeout_seconds: 30,
								})
								await click("button", "Save new version")
								await view(detail, "Apply my edits to v2")
								expect(
									await evaluate<string>(
										"document.activeElement?.value ?? Array.from(document.querySelectorAll('label')).find(label => label.textContent === 'Description')?.control?.value",
									),
								).toBe(draft)
								expect((await other.agents.retrieve(agent.id)).version).toBe(2)
								await click("button", "Apply my edits to v2")
								await click("button", "Save new version")
								await view(detail, "v3")
								expect(await other.agents.retrieve(agent.id)).toMatchObject({
									version: 3,
									description: draft,
									system: newerSystem,
									subagents: { max_concurrent: 2 },
									stream_idle_timeout_seconds: 30,
								})
								await evaluate<void>("history.back()")
								await view("/agents", name)
								await evaluate<void>("history.forward()")
								await view(detail, "v3")
								expect(
									await evaluate<boolean>(
										'(document.body?.innerText ?? "").includes(' + JSON.stringify(draft) + ")",
									),
								).toBe(true)
								expect(versionPages).toEqual([])
								await click("button", "Version history")
								await view(detail, "Version 3 (current)")
								await view(detail, "Follows latest · generation 3")
								await view(detail, "Fixed · generation 1")
								await click("button", "Older versions")
								await view(detail, "Version history is temporarily unavailable.")
								await click("button", "Try again")
								await view(detail, "Version 1")
								expect(versionPages).toEqual([null, expect.any(String), versionPages[1]])
								await click("a", "Version 1")
								await view(detail, "Read-only revision")
								await view(detail, originalSystem)
								expect(await evaluate<string>("location.search")).toBe("?version=1&view=versions")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const versions = document.querySelector('section[aria-label="Agent version history"]');
										return versions?.querySelector('[aria-current="page"]')?.textContent === 'Version 1' &&
											[...versions.querySelectorAll(':scope > ul > li a')].map(link => link.textContent).join(',') ===
												'Version 3 (current),Version 2,Version 1';
									})()`),
									"the selected older revision and all of the loaded history",
								)
								expect(
									(await other.agents.versions.list(agent.id, { limit: 2 })).data.map(
										({ version }) => version,
									),
								).toEqual([3, 2])
								await click("a", "Version 2")
								await view(detail, "Read-only revision")
								await click("a", "Start session")
								await view("/sessions/new", "Task")
								expect((await other.sessions.list()).data).toHaveLength(0)
								const task = "Fix the failing test.\nKeep the public behavior unchanged."
								await fill("textarea", task)
								await click("button", "Create environment")
								await until(
									() =>
										evaluate<boolean>(
											"[...document.querySelectorAll('label')].find(label => label.textContent === 'Agent')?.control?.selectedOptions[0]?.textContent.includes('v2')",
										),
									"the selected agent revision after environment setup",
								)
								await click("button", "Start session")
								const session = await until(
									async () => (await other.sessions.list()).data[0],
									"the created task session",
								)
								expect((await other.sessions.retrieve(session.id)).agent).toMatchObject({
									id: agent.id,
									version: 2,
									system: newerSystem,
								})
								const path = "/sessions/" + session.id
								await view(path, "Fix the failing test.")
								await until(
									async () =>
										(await other.sessions.events.list(session.id)).data.some(
											(event) =>
												event.type === "user.message" &&
												JSON.stringify(event.content[0]) ===
													JSON.stringify({ type: "text", text: task }),
										),
									"the original task in the persisted transcript before reload",
								)
								const beforeReload = await evaluate<number>("performance.timeOrigin")
								await send("Page.reload")
								await until(
									() => evaluate<boolean>(`performance.timeOrigin !== ${beforeReload}`),
									"a fresh page after reload",
								)
								await view(path, "Fix the failing test.")
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('textarea[aria-label=\"Message\"]') !== null",
										),
									"the restored composer",
								)
								const messages = (await other.sessions.events.list(session.id)).data.filter(
									(event) => event.type === "user.message",
								)
								expect(messages).toHaveLength(1)
								expect(messages[0]).toMatchObject({ content: [{ type: "text", text: task }] })
								await until(
									async () => (await other.sessions.retrieve(session.id)).status === "idle",
									"the completed session",
								)
								await send("Page.navigate", { url: origin + path })
								await view(path, "Fix the failing test.")
								const draftReply = "Bring the result to the next reading group."
								await fill('textarea[aria-label="Message"]', draftReply)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 1600,
									height: 900,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await click("button", "Recorded events")
								await view(path, "recorded events on this page through sequence")
								const eventsUrl = await evaluate<string>("location.href")
								expect(new URL(eventsUrl).searchParams.get("details")).toBe("events")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('[aria-label="Recorded events"] select')?.getClientRects().length > 0`,
										),
									"a visible event filter without opening a settings disclosure",
								)
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const events = document.querySelector('[aria-label="Session activity"]')?.getBoundingClientRect();
											const conversation = document.querySelector('[aria-label="Conversation"]')?.getBoundingClientRect();
											const composer = document.querySelector('textarea[aria-label="Message"]');
											return events?.width > 0 && conversation?.width > 0
												&& conversation.right <= events.left && events.right <= innerWidth
												&& composer?.getClientRects().length > 0
												&& composer.value === ${JSON.stringify(draftReply)};
										})()`),
									"recorded events beside the conversation and its unsent reply",
								)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const events = document.querySelector('[aria-label="Session activity"]')?.getBoundingClientRect();
											return events?.width > 0 && events.right <= innerWidth
												&& document.querySelector('textarea[aria-label="Message"]')?.getClientRects().length === 0;
										})()`),
									"recorded events as the primary view on a phone",
								)
								await click("button", "Close recorded events")
								await until(
									() =>
										evaluate<string>(
											`(() => { const composer = document.querySelector('textarea[aria-label="Message"]'); return composer?.getClientRects().length > 0 ? composer.value : ""; })()`,
										).then((value) => value === draftReply),
									"the unsent reply preserved after inspecting events",
								)
								await send("Emulation.clearDeviceMetricsOverride")
								await evaluate<void>(
									`document.querySelector('textarea[aria-label="Message"]').select()`,
								)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Backspace",
									windowsVirtualKeyCode: 8,
								})
								await send("Input.dispatchKeyEvent", {
									type: "keyUp",
									key: "Backspace",
									windowsVirtualKeyCode: 8,
								})
								await send("Page.navigate", { url: eventsUrl })
								await view(path, "recorded events on this page through sequence")
								await click("button", "Close recorded events")
								await click("button", "Session details")
								await view(path, "recorded events on this page through sequence")
								await until(
									() =>
										evaluate<boolean>(
											`new URLSearchParams(location.search).get("details") === "true"`,
										),
									"the link to the opened Session details",
								)
								const release = Promise.withResolvers<void>()
								const loading = {
									path: `/v1/sessions/${session.id}/events`,
									release: release.promise,
									requested: false,
								}
								pausedTranscript = loading
								try {
									await send("Page.reload")
									await until(() => loading.requested, "the reloaded transcript request")
									await view(path, "Loading session…")
								} finally {
									pausedTranscript = undefined
									release.resolve()
								}
								await view(path, "recorded events on this page through sequence")
								await view(path, "Fix the failing test.")
								const retained: Array<JsonSessionEvent> = []
								for await (const event of other.sessions.events.list(session.id, { limit: 2 })) {
									retained.push(event)
								}
								const actual = retained.toSorted((left, right) => left.seq - right.seq)
								const savedMessage = actual.find((event) => event.type === "user.message")
								assert.ok(savedMessage)
								expect(actual.some((event) => event.type !== "user.message")).toBe(true)
								await evaluate(`[...document.querySelectorAll("summary")]
									.find(summary => summary.textContent.trim() === "Recorded events").click()`)
								const eventPanel =
									"document.querySelector('section[aria-label=\"Recorded events\"]')"
								const chooseEventType = (value: string) =>
									evaluate(`(() => {
										const select = ${eventPanel}.querySelector("select");
										select.value = ${JSON.stringify(value)};
										select.dispatchEvent(new Event("change", { bubbles: true }));
									})()`)
								await chooseEventType("user.message")
								const eventLabel = `#${savedMessage.seq} user.message`
								const message = savedMessage.content.find(({ type }) => type === "text")
								assert.ok(message?.type === "text")
								const messageText = message.text
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const rows = ${eventPanel}.querySelectorAll("ol li");
											const button = rows[0]?.querySelector("button");
										return rows.length === 1 && button?.getAttribute("aria-expanded") === "false" &&
											button.textContent.includes(${JSON.stringify(eventLabel)}) &&
											button.textContent.includes(${JSON.stringify(messageText)}) &&
											rows[0].querySelector("pre") === null;
										})()`),
									"the saved message preview before opening JSON",
								)
								await evaluate(`${eventPanel}.querySelector("ol li button").click()`)
								const inspected = await until(
									() =>
										evaluate<string | undefined>(`${eventPanel}.querySelector("pre")?.textContent`),
									"the selected event's saved JSON",
								)
								const savedEventJson: unknown = JSON.parse(inspected)
								expect(savedEventJson).toEqual(savedMessage)
								await chooseEventType("")
								await until(
									() =>
										evaluate<boolean>(`${eventPanel}.querySelectorAll("ol li").length === ${Math.min(actual.length, 20)} &&
											${eventPanel}.querySelector("pre") === null`),
									"all captured event rows with selection cleared",
								)
								const directory = await mkdtemp(join(tmpdir(), "session-trace-"))
								try {
									let downloaded = false
									const stopListening = browser.onDownloadProgress((params) => {
										if (params["state"] === "completed") {
											downloaded = true
										}
									})
									await send("Browser.setDownloadBehavior", {
										behavior: "allow",
										eventsEnabled: true,
										downloadPath: directory,
									})
									await click("button", "Export trace")
									await until(() => downloaded, "Chrome to finish writing the trace download")
									stopListening()
									const exported = await readFile(
										join(directory, session.id + "-trace.json"),
										"utf8",
									)
									const parsed: unknown = JSON.parse(exported)
									const trace = Schema.decodeUnknownSync(
										Schema.Struct({
											type: Schema.Literal("session_trace"),
											through_seq: Schema.Finite,
											events: Schema.Array(
												Schema.Struct({ id: Schema.String, seq: Schema.Finite }),
											),
										}),
									)(parsed)
									expect(trace.events.map((event) => event.id)).toEqual(
										actual.map((event) => event.id),
									)
									expect(trace.through_seq).toBe(actual.at(-1)?.seq)
									expect(exported).not.toContain(TEST_API_KEY)
								} finally {
									await rm(directory, { recursive: true, force: true })
								}
								const originalEnvironment = await other.environments.retrieve(
									session.environment_id,
								)
								await click("a", "Environments")
								await view("/environments", originalEnvironment.name)
								await click("a", "New environment")
								await view("/environments/new", "Network access")
								const setupPanel = (id: string, open: boolean, summary: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const panel = document.getElementById(${JSON.stringify(id)})
											const field = panel?.querySelector('textarea[aria-label="Setup script"]')
											const instructions = document.querySelector("main")?.innerText.includes("Bash, run after the packages install.")
											return panel?.open === ${open} &&
												field !== null &&
												panel.querySelector("summary")?.textContent.includes(${JSON.stringify(summary)}) &&
												instructions === ${open}
										})()`),
										open
											? "the expanded machine setup fields"
											: "the collapsed machine setup with its summary",
									)
								const toggleSetup = (id: string) =>
									evaluate<void>(
										`document.querySelector(${JSON.stringify("#" + id + " > summary")}).click()`,
									)
								await setupPanel("environment-setup-panel", false, "Optional")
								await fill("#environment-name", "Source workspace")
								await evaluate<void>(`
									(() => {
										const field = document.getElementById("network-access")
										field.value = "limited"
										field.dispatchEvent(new Event("change", { bubbles: true }))
									})()
								`)
								await click("button", "Add host")
								await fill('[aria-label="Allowed host 1"]', "example.com")
								const script = "printf '%s' ready > /tmp/source-review-ready"
								await toggleSetup("environment-setup-panel")
								await setupPanel("environment-setup-panel", true, "Optional")
								await fill("#environment-setup-script", script)
								const writesBeforeSetup = browserEnvironmentWrites
								await fill("#environment-setup-apt", "jq")
								await toggleSetup("environment-setup-panel")
								await setupPanel("environment-setup-panel", false, "1 package · Setup script")
								await view("/environments/new", "Add deb.debian.org to allowed hosts")
								expect(
									await evaluate<boolean>(`Array.from(document.querySelectorAll("button")).some(
										button => button.textContent.trim() === "Create environment" && button.disabled
									)`),
								).toBe(true)
								expect((await other.environments.list()).data.map(({ id }) => id)).toEqual([
									originalEnvironment.id,
								])
								await evaluate<void>('document.querySelector("main form").requestSubmit()')
								await click("button", "Add host")
								await fill('[aria-label="Allowed host 2"]', "deb.debian.org")
								await click("button", "Create environment")
								const environment = await until(
									async () =>
										(await other.environments.list()).data.find(
											({ name }) => name === "Source workspace",
										),
									"the environment created in Chrome",
								)
								expect(browserEnvironmentWrites).toBe(writesBeforeSetup + 1)
								const environmentPath = "/environments/" + environment.id
								await view(environmentPath, "example.com")
								await view(environmentPath, script)
								const expectedConfig = {
									type: "cloud",
									networking: {
										type: "limited",
										allowed_hosts: ["example.com", "deb.debian.org"],
										allow_mcp_servers: false,
										allow_package_managers: false,
									},
									packages: { apt: ["jq"] },
									setup: { script },
								}
								expect((await other.environments.retrieve(environment.id)).config).toEqual(
									expectedConfig,
								)
								await click("button", "Edit")
								await setupPanel("environment-edit-panel", false, "1 package · Setup script")
								const description = "Workspace for reviewing source changes."
								await fill("#environment-edit-description", description)
								await click("button", "Save changes")
								await view(environmentPath, description)
								expect(await other.environments.retrieve(environment.id)).toMatchObject({
									description,
									config: expectedConfig,
								})
								await send("Page.navigate", { url: origin + path })
								await view(path, "Schedule this session")
								const firstEnvironmentPage = await other.environments.list({
									limit: 1,
									order: "desc",
								})
								expect(firstEnvironmentPage.data.map(({ id }) => id)).toEqual([environment.id])
								expect(firstEnvironmentPage.next_page).toBeTruthy()
								limitEnvironmentList = true
								failingEnvironment = originalEnvironment.id
								await click("a", "Schedule this session")
								await view("/automations/new", "Each run starts a new workspace.")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const buttons = [...document.querySelectorAll("main button")]
										return buttons.some(button => button.textContent === "Retry selected environment") &&
											buttons.some(button => button.textContent === "Load more environments" && !button.disabled)
									})()`),
									"independent inventory paging while the saved Environment lookup fails",
								)
								failingEnvironment = undefined
								await click("button", "Retry selected environment")
								const selectedEnvironment = () =>
									evaluate<boolean>(`(() => {
									const field = document.getElementById("workspace-environment")
									return field?.value === ${JSON.stringify(originalEnvironment.id)} &&
										field.selectedOptions[0]?.textContent === ${JSON.stringify(originalEnvironment.name)} &&
										[...field.options].some(option => option.value === ${JSON.stringify(environment.id)})
								})()`)
								await until(
									selectedEnvironment,
									"the saved Environment from outside the first page",
								)
								expect((await other.automations.list()).data).toHaveLength(0)
								await click("button", "Resources and credentials")
								await view("/automations/new", "Application tools")
								await evaluate(
									"(() => { const field = document.querySelector('#automation-tools'); field.value = 'wait'; field.dispatchEvent(new Event('change', { bubbles: true })); })()",
								)
								await click("button", "Create automation")
								const automation = await until(
									async () => (await other.automations.list()).data[0],
									"the automation created from the session",
								)
								await view("/automations/" + automation.id, "Schedule")
								await send("Emulation.setDeviceMetricsOverride", {
									width: 784,
									height: 1047,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const clipped = await evaluate<Array<string>>(`(() => {
									const actions = ["Export as code", "Run now", "Connect endpoint", "Pause", "Edit", "Archive"]
									const controls = [...document.querySelectorAll("main header :is(a, button), [aria-label='Automation actions'] :is(a, button)")]
									return actions.filter(label => {
										const control = controls.find(element => element.textContent.trim() === label)
										if (!control) return true
										const bounds = control.getBoundingClientRect()
										return bounds.width === 0 || bounds.left < 0 || bounds.right > innerWidth
									})
								})()`)
								expect(clipped, "automation actions clipped in a narrow desktop window").toEqual([])
								await send("Emulation.clearDeviceMetricsOverride")
								expect(await other.automations.retrieve(automation.id)).toMatchObject({
									agent: { id: session.agent.id, version: session.agent.version },
									environment_id: session.environment_id,
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: task }] },
									],
									resources: [],
									vault_ids: [],
									mcp_server_credentials: [],
									custom_tools: "wait",
								})

								await click("button", "Pause")
								await until(
									async () => (await other.automations.retrieve(automation.id)).status === "paused",
									"the paused automation",
								)
								await click("button", "Resume")
								await until(
									async () => (await other.automations.retrieve(automation.id)).status === "active",
									"the resumed automation",
								)
								await click("button", "Edit")
								await until(selectedEnvironment, "the saved Environment in the automation editor")
								await until(
									() =>
										evaluate<boolean>(
											"Array.from(document.querySelectorAll('label')).some(label => { if (label.textContent !== 'Description' || !label.control) return false; label.control.focus(); return true })",
										),
									"automation description editor",
								)
								await send("Input.insertText", { text: "Scheduled source review" })
								await view("/automations/" + automation.id, "Application tools")
								await evaluate<void>(
									"(() => { const field = document.querySelector('#automation-tools'); field.value = 'refuse'; field.dispatchEvent(new Event('change', { bubbles: true })); })()",
								)
								await click("button", "Save")
								await until(async () => {
									const edited = await other.automations.retrieve(automation.id)
									return (
										edited.description === "Scheduled source review" &&
										edited.custom_tools === "refuse"
									)
								}, "the saved automation edit")
								expect((await other.automations.retrieve(automation.id)).environment_id).toBe(
									originalEnvironment.id,
								)
								expect(environmentPages.length).toBeGreaterThan(0)
								expect(environmentPages.every((page) => page === null)).toBe(true)
								limitEnvironmentList = false

								const automationPath = "/automations/" + automation.id
								const beforeRepin = await other.automations.retrieve(automation.id)
								await click("button", "Use v3")
								await view(automationPath, "pinned to v3")
								const repinned = await other.automations.retrieve(automation.id)
								expect(repinned).toMatchObject({
									revision: beforeRepin.revision + 1,
									agent: { id: agent.id, version: 3 },
									environment_id: beforeRepin.environment_id,
								})
								await click("button", "Archive")
								await view(
									automationPath,
									`Archive ${repinned.name} (revision ${repinned.revision})?`,
								)
								expect(await other.automations.retrieve(automation.id)).toEqual(repinned)
								await click("button", "Archive automation")
								await view(automationPath, "Archived")
								expect(await other.automations.retrieve(automation.id)).toMatchObject({
									status: "archived",
									agent: repinned.agent,
								})
								expect(
									await evaluate<boolean>(
										"[...document.querySelectorAll('main button')].some(button => button.textContent.trim() === 'Run now')",
									),
								).toBe(false)

								await send("Page.navigate", { url: origin + detail })
								await view(detail, "v3")
								const verifyCliExample = async (revision: number) => {
									await click("button", "Code examples")
									await view(detail, `Start a new session using agent v${revision}.`)
									await until(
										() =>
											evaluate<boolean>(
												"Array.from(document.querySelector('[aria-label=\"Integration examples\"] select')?.options ?? []).some(option => option.value === " +
													JSON.stringify(environment.id) +
													")",
											),
										"the available example environment",
									)
									await evaluate(
										"(() => { const select = document.querySelector('[aria-label=\"Integration examples\"] select'); select.value = " +
											JSON.stringify(environment.id) +
											"; select.dispatchEvent(new Event('change', { bubbles: true })); })()",
									)
									await until(
										() =>
											evaluate<boolean>(
												"document.querySelector('[aria-label=\"Integration examples\"] code')?.textContent.includes(" +
													JSON.stringify(environment.id) +
													")",
											),
										"deployment-specific example",
									)
									await click("button", "CLI")
									const example = await evaluate<string>(
										"document.querySelector('[aria-label=\"Integration examples\"] code').textContent",
									)
									expect(example).toContain("https://api.test")
									expect(example).toContain(agent.id)
									expect(example).toContain(environment.id)
									expect(example).toContain(`"version":${revision}`)
									expect(example).not.toContain(TEST_API_KEY)
								}
								await verifyCliExample(3)
								await click("button", "Version history")
								await click("a", "Version 2")
								await view(detail, "Read-only revision")
								await verifyCliExample(2)
								const rollback = () =>
									evaluate<void>(
										`document.querySelector('button[aria-label="Roll back to version 2"]').click()`,
									)
								await rollback()
								await view(detail, "Publish version 2 as version 4?")
								await click("button", "Cancel")
								expect((await other.agents.retrieve(agent.id)).version).toBe(3)
								await rollback()
								await click("button", "Confirm rollback")
								await view(detail, "Version 4 (current)")
								await view(detail, "Follows latest · generation 4")
								expect(await other.agents.retrieve(agent.id)).toMatchObject({
									version: 4,
									system: newerSystem,
									description: null,
								})
								expect((await other.sessions.retrieve(session.id)).agent.version).toBe(2)
								expect((await other.sessions.list()).data.map((value) => value.id)).toEqual([
									session.id,
								])
								process.stdout.write(
									JSON.stringify({ browser: version, routes, persistedVersion: 4 }) + "\n",
								)
							}),
						)
					} finally {
						await other.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"starts from the empty Sessions page and opens the first Session",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the first session journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const title = "Reading list review"
					const prompt = "Find the unread titles in River Maps and Field Notes."
					const instructions = "Use only the reading list supplied with each task."
					const limitWrites: Array<unknown> = []
					const agentWrites: Array<{ key: string; body: unknown }> = []
					let environmentId: string | undefined
					let environmentWrites = 0
					const releaseEnvironment = Promise.withResolvers<void>()
					let sessionId: string | undefined
					let sessionWrites = 0
					const dashboardFetch: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						const path = new URL(request.url).pathname
						if (request.method === "POST" && path === "/v1/agents") {
							const key = request.headers.get("idempotency-key")
							assert.ok(key)
							agentWrites.push({ key, body: await request.clone().json() })
							const real = await apiFetch(request)
							if (agentWrites.length !== 1) {
								return real
							}
							expect(real.ok).toBe(true)
							await real.body?.cancel()
							return Response.json(
								{ error: { type: "api_error", message: "The Agent create response was lost." } },
								{ status: 503 },
							)
						}
						if (request.method === "POST" && path === "/v1/environments") {
							environmentWrites++
							const real = await apiFetch(request)
							expect(real.ok).toBe(true)
							environmentId = ((await real.clone().json()) as { id: string }).id
							await releaseEnvironment.promise
							return real
						}
						if (request.method === "POST" && path === "/v1/sessions") {
							sessionWrites++
							const real = await apiFetch(request)
							expect(real.ok).toBe(true)
							sessionId = ((await real.clone().json()) as { id: string }).id
							return real
						}
						if (request.method !== "POST" || path !== `/v1/sessions/${sessionId}`) {
							return apiFetch(request)
						}
						limitWrites.push(await request.clone().json())
						if (limitWrites.length === 1) {
							expect((await apiFetch(request)).status).toBe(200)
						}
						return Response.json(
							{ error: { type: "upstream_error", message: "The update could not be confirmed." } },
							{ status: 503 },
						)
					}
					let modelId = ""
					try {
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
												if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
												button.click()
												return true
											})`),
										label,
									)
								const pressEnter = async () => {
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: "Enter",
										code: "Enter",
										windowsVirtualKeyCode: 13,
										text: "\r",
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: "Enter",
										code: "Enter",
										windowsVirtualKeyCode: 13,
									})
								}
								const submitWithKeyboard = async (label: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
										const button = [...document.querySelectorAll('main button')].find(button =>
											button.textContent.trim() === ${JSON.stringify(label)} && !button.disabled);
										button?.focus();
										return button != null && document.activeElement === button;
									})()`),
										`focus on ${label}`,
									)
									await pressEnter()
								}
								const fill = async (id: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const input = document.getElementById(${JSON.stringify(id)})
												if (!input || input.disabled) return false
												input.focus()
												input.select()
												return document.activeElement === input
											})()`),
										id,
									)
									await send("Input.insertText", { text: value })
								}
								const signInAgain = async (kind: "agent", action: string) => {
									const field = `session-setup-${kind}-sign-in-key`
									await fill(field, TEST_API_KEY)
									await click("Sign in")
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.textContent.trim() === ${JSON.stringify(action)}`,
											),
										`focus on ${action} after sign-in`,
									)
									expect(await evaluate<string>("location.pathname")).toBe("/sessions/new")
									expect(
										await evaluate<string>(`document.getElementById("session-title").value`),
									).toBe(title)
									expect(
										await evaluate<string>(`document.getElementById("session-task").value`),
									).toBe(prompt)
								}
								const seeSession = () =>
									until(
										() =>
											evaluate<boolean>(`
												location.pathname.startsWith("/sessions/sess_") &&
												document.querySelector("h1")?.textContent === ${JSON.stringify(title)} &&
												document.querySelector('[aria-label="Session transcript"]')?.textContent.includes(${JSON.stringify("Echo: " + prompt)})
											`),
										"the named session and its saved assistant reply",
									)
								await send("Page.navigate", { url: origin + "/" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const first = document.querySelector('[aria-label="Start a session"]');
											const start = first?.querySelector('a[href="/sessions/new"]');
											// The filters stay on an empty first page; the start action is in the header and under them.
											if (location.pathname !== "/sessions" || !start ||
												!document.querySelector('form[aria-label="Sessions"]')) return false;
											start.click();
											return true;
										})()`),
									"the empty Sessions page, its filters and its New session action",
								)
								const documentStart = await evaluate<number>("performance.timeOrigin")
								const toggleOptions = async () => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const summary = document.querySelector("#session-options > summary")
												summary?.focus()
												return summary != null && document.activeElement === summary
											})()`),
										"keyboard focus on the Session options",
									)
									await pressEnter()
								}
								await until(
									() =>
										evaluate<boolean>(`document.querySelector("#session-options")?.open === false &&
											!document.querySelector("#session-title") &&
											!document.querySelector("#session-start-spend-limit") &&
											document.querySelector("#session-setup-agent")?.getClientRects().length > 0`),
									"first-run workspace setup with optional Session settings closed",
								)
								const { data: starterModels } = await owner.models.list({ harness: "pi", limit: 3 })
								const [starterModel] = starterModels
								assert.ok(starterModel)
								modelId = starterModel.id
								const starters = '[aria-label="Suggested models"] button'
								const actualStarters = await until(
									() =>
										evaluate<Array<string> | undefined>(`(() => {
										const buttons = [...document.querySelectorAll(${JSON.stringify(starters)})];
										return buttons.length > 0 && buttons.every(button => button.getClientRects().length > 0)
											? buttons.map(button => button.textContent.trim()) : undefined;
									})()`),
									"a short list of available model choices on the first Agent form",
								)
								expect(actualStarters).toEqual(starterModels.map(({ id }) => id))
								expect(
									await evaluate<string>("document.getElementById('session-setup-model').value"),
								).toBe("")
								expect(agentWrites).toEqual([])
								await submitWithKeyboard(modelId)
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.id === 'session-setup-model' &&
										document.activeElement.value === ${JSON.stringify(modelId)} &&
										!document.querySelector(${JSON.stringify(starters)})`),
									"the explicitly selected model and focus on its input",
								)
								await toggleOptions()
								await fill("session-title", title)
								await fill("session-task", prompt)
								await fill("session-start-spend-limit", "invalid limit")
								await fill("session-setup-agent", "Reading list helper")
								await click("Browse models")
								await fill("session-setup-model", "lab/no-matching-reading-model")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector("#session-setup-models")?.innerText.includes("No matching models") &&
											document.querySelector("#session-setup-model")?.value === "lab/no-matching-reading-model"`),
									"an unmatched model ID that stays editable",
								)
								expect(await owner.agents.list().then(({ data }) => data)).toEqual([])
								await fill("session-setup-model", modelId.slice(0, -1))
								await click(modelId)
								await until(
									() =>
										evaluate<boolean>(`document.querySelector("#session-setup-models")?.hidden &&
											document.activeElement?.id === "session-setup-model" &&
											document.activeElement.value === ${JSON.stringify(modelId)}`),
									"the selected catalog model with focus restored",
								)
								await fill("session-setup-instructions", instructions)
								await click("Create agent")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector("main")?.innerText.includes("The Agent create response was lost.")`,
										),
									"the lost Agent create response",
								)
								const [savedAgent] = (await owner.agents.list()).data
								assert.ok(savedAgent)
								expect(
									await evaluate<number>(
										`fetch("/auth/sign-out", { method: "POST" }).then(result => result.status)`,
									),
								).toBe(204)
								await click("Retry creating agent")
								await signInAgain("agent", "Retry creating agent")
								expect(
									await evaluate<string>(`document.getElementById("session-setup-agent").value`),
								).toBe(savedAgent.name)
								expect(
									await evaluate<string>(`document.getElementById("session-setup-model").value`),
								).toBe(modelId)
								expect(
									await evaluate<string>(
										`document.getElementById("session-setup-instructions").value`,
									),
								).toBe(instructions)
								expect(agentWrites).toEqual([agentWrites[0], agentWrites[0]])
								await submitWithKeyboard("Retry creating agent")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.textContent === "Create your first environment"`,
										),
									"keyboard focus on the next required setup step after saving the Agent",
								)
								await fill("session-setup-environment", "Reading list workspace")
								await submitWithKeyboard("Create environment")
								try {
									await until(
										() => environmentId,
										"the Environment committed behind the held response",
									)
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button =>
										button.textContent.trim() === "Creating environment…" && button.disabled &&
										button.closest("form").getAttribute("aria-busy") === "true")`),
										"the visible pending Environment save",
									)
									expect((await owner.sessions.list()).data).toEqual([])
								} finally {
									releaseEnvironment.resolve()
								}
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.textContent === "Workspace" && !document.querySelector("#session-setup-environment")`,
										),
									"keyboard focus on the saved Workspace choices after Environment setup",
								)
								expect(environmentWrites).toBe(1)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
								await toggleOptions()
								await until(
									() =>
										evaluate<boolean>(`!document.querySelector("#session-start-spend-limit") &&
											document.querySelector("#session-options > summary")?.textContent.includes("Enter a valid spend limit") &&
											[...document.querySelectorAll("button")].some(
												button => button.textContent.trim() === "Start session" && button.disabled
											)`),
									"the collapsed invalid spend limit to remain visible and block the start",
								)
								expect((await owner.sessions.list()).data).toEqual([])
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const link = document.querySelector('#session-start-hint button');
										if (link?.textContent.trim() !== 'Review Session options') return false;
										link.focus(); return document.activeElement === link;
									})()`),
									"keyboard access to the Session options from the start action",
								)
								await pressEnter()
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.id === "session-options-trigger" &&
											document.getElementById("session-title")?.value === ${JSON.stringify(title)} &&
											document.getElementById("session-start-spend-limit")?.value === "invalid limit"`),
									"retained title and spend limit after reopening",
								)
								await fill("session-start-spend-limit", ".05")
								await toggleOptions()
								await until(
									() =>
										evaluate<boolean>(`!document.querySelector("#session-start-spend-limit") &&
											document.querySelector("#session-options > summary")?.textContent.includes("Limit $0.05")`),
									"the collapsed configured spend limit",
								)
								await click("Start session")
								await seeSession()
								expect(await evaluate<string>("location.pathname")).toBe("/sessions/" + sessionId)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('[aria-label="Model usage"]')?.innerText.includes("Model spend limit $0.05")`,
										),
									"the saved starting model spend limit",
								)
								const [started] = (await owner.sessions.list()).data
								assert.ok(started)
								expect(started.agent.id).toBe(savedAgent.id)
								expect(started.environment_id).toBe(environmentId)
								expect(agentWrites).toEqual([agentWrites[0], agentWrites[0], agentWrites[0]])
								expect(environmentWrites).toBe(1)
								expect(sessionWrites).toBe(1)
								expect((await owner.agents.list()).data.map(({ id }) => id)).toEqual([
									savedAgent.id,
								])
								expect((await owner.environments.list()).data.map(({ id }) => id)).toEqual([
									environmentId,
								])
								const environmentPath = "/environments/" + started.environment_id
								const seeWorkspace = (open: boolean) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session summary"] a')].some(link => {
												if (link.textContent !== "Reading list workspace" || link.pathname !== ${JSON.stringify(environmentPath)}) return false
												if (${open}) link.click()
												return true
											})`),
										"the named Environment linked to this session's saved Environment",
									)
								await seeWorkspace(false)
								expect(
									(await owner.sessions.retrieve(started.id)).model_spend_limit_micro_usd,
								).toBe(50_000)
								await click("Edit spend limit")
								await fill("session-model-spend-limit", "0.06")
								await click("Save spend limit")
								await until(
									() =>
										evaluate<boolean>(
											`!document.getElementById("session-model-spend-limit") &&
											 document.querySelector('[aria-label="Model usage"]')?.innerText.includes("Model spend limit $0.06")`,
										),
									"the saved limit after the update reply was lost",
								)
								await until(
									async () =>
										(await owner.sessions.retrieve(started.id)).model_spend_limit_micro_usd ===
										60_000,
									"the updated spend limit persisted by the API",
								)
								await click("Edit spend limit")
								await fill("session-model-spend-limit", "0.07")
								await click("Save spend limit")
								await until(
									() =>
										evaluate<boolean>(
											`document.getElementById("session-model-spend-limit")?.value === "0.07" &&
											 document.querySelector('[aria-label="Model usage"]')?.innerText.includes("The update could not be confirmed.")`,
										),
									"the uncommitted edit retained with its error",
								)
								expect(limitWrites).toEqual([
									{ model_spend_limit_micro_usd: 60_000 },
									{ model_spend_limit_micro_usd: 70_000 },
								])
								expect(
									(await owner.sessions.retrieve(started.id)).model_spend_limit_micro_usd,
								).toBe(60_000)
								await send("Page.reload")
								await seeSession()
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('[aria-label="Model usage"]')?.innerText.includes("Model spend limit $0.06")`,
										),
									"the updated spend limit after reopening the session",
								)
								await seeWorkspace(true)
								await until(
									() =>
										evaluate<boolean>(`location.pathname === ${JSON.stringify(environmentPath)} &&
											document.querySelector("h1")?.textContent === "Reading list workspace"`),
									"the linked Environment page",
								)
							}),
						)
						const sessions = (await owner.sessions.list()).data
						expect(sessions).toHaveLength(1)
						const [session] = sessions
						assert.ok(session)
						expect(session.title).toBe(title)
						expect(await owner.agents.retrieve(session.agent.id)).toMatchObject({
							name: "Reading list helper",
							model: { id: modelId },
							system: instructions,
							version: session.agent.version,
						})
						expect(await owner.environments.retrieve(session.environment_id)).toMatchObject({
							name: "Reading list workspace",
						})
						expect(
							(await owner.sessions.events.list(session.id)).data.filter(
								(event) => event.type === "user.message",
							),
						).toMatchObject([{ content: [{ type: "text", text: prompt }] }])
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"keeps focus in the Task while Environment setup finishes in the background",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const release = Promise.withResolvers<void>()
						try {
							await owner.agents.create({ name: "Reading list helper", model: "gpt-4o-mini" })
							const forward: typeof fetch = async (input, init) => {
								const request = new Request(input, init)
								const response = await apiFetch(request)
								if (
									request.method === "POST" &&
									new URL(request.url).pathname === "/v1/environments"
								) {
									expect(response.ok).toBe(true)
									await release.promise
								}
								return response
							}
							await withDashboard(forward, (origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									const { click, fill, text } = connectionControls(browser)
									const task = "Keep the original reading order."
									await send("Page.navigate", { url: origin + "/sessions/new" })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Create environment")
									try {
										await text("Creating environment…")
										await fill("#session-task", task)
									} finally {
										release.resolve()
									}
									await until(
										() =>
											evaluate<boolean>(`!document.getElementById("session-setup-environment") &&
							document.querySelector('main h2[tabindex="-1"]')?.textContent === "Workspace"`),
										"the Workspace choices after setup handoff",
									)
									const focus = await evaluate<string>(
										"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.activeElement.id))))",
									)
									expect(focus).toBe("session-task")
									expect(
										await evaluate<string>(`document.getElementById("session-task").value`),
									).toBe(task)
									await click("Start session")
									await text("Echo: " + task)
									expect((await owner.sessions.list()).data).toHaveLength(1)
								}),
							)
						} finally {
							release.resolve()
							await owner.close()
						}
					})
				}),
			),
		)
	},
)
