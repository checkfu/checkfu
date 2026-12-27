import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"protects an Environment edit through navigation, sign-in, and revision review",
	{ timeout: 90_000, tags: ["acceptance"] },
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
					const releaseRead = Promise.withResolvers<void>()
					try {
						const environment = await owner.environments.create({ name: "Reading workspace" })
						const path = `/environments/${environment.id}`
						const writes: Array<{ readonly status: number; readonly body: unknown }> = []
						let holdRefresh = false
						let startedRefresh = false
						const browserFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (new URL(request.url).pathname !== `/v1${path}`) {
								return apiFetch(request)
							}
							if (request.method === "GET" && holdRefresh && request.headers.has("authorization")) {
								holdRefresh = false
								startedRefresh = true
								await releaseRead.promise
							}
							const body: unknown = request.method === "POST" ? await request.clone().json() : null
							const response = await apiFetch(request)
							if (request.method !== "POST") {
								return response
							}
							writes.push({ status: response.status, body })
							return response
						}
						await withDashboard(browserFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button, main summary')].some(control => {
								if (control.matches(':disabled') || control.getClientRects().length === 0 || !control.textContent.trim().startsWith(${JSON.stringify(label)})) return false
								control.click()
								return true
							})`),
										label,
									)
								const fill = async (id: string, text: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
									const field = document.getElementById(${JSON.stringify(id)})
									if (!field || field.matches(':disabled')) return false
									field.focus()
									field.select()
									return document.activeElement === field
								})()`),
										id,
									)
									await send("Input.insertText", { text })
								}
								const sees = (text: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`,
											),
										text,
									)
								const signOut = async () =>
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out", { method: "POST" }).then(r => r.status)',
										),
									).toBe(204)
								const signIn = async (key: string) => {
									await fill("environment-sign-in-key", key)
									await click("Sign in")
								}
								const draftName = "Reading workspace for reviews"
								const script = "printf '%s\\n' ready\n"
								const openSetup = () =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												const panel = document.querySelector('#environment-edit-panel');
												if (!panel) return false;
												if (!panel.open) panel.querySelector('summary').click();
												return panel.open;
											})()`),
										"the open machine setup panel",
									)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + path })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit")
								await openSetup()
								await fill("environment-edit-script", script)
								await openDashboardLink(evaluate, "/environments")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
										),
									"the navigation warning for an edited Environment",
									5000,
								)
								expect(await evaluate<string>("location.pathname")).toBe(path)
								await click("Keep editing")
								expect(
									await evaluate<string>(
										`document.querySelector('#environment-edit-script').value`,
									),
								).toBe(script)
								await click("Cancel")
								await click("Discard changes")
								await until(
									() => evaluate<boolean>(`document.activeElement?.textContent?.trim() === 'Edit'`),
									"focus on Edit after discarding changes",
								)
								expect(writes).toEqual([])
								expect(await owner.environments.retrieve(environment.id)).toEqual(environment)
								await click("Edit")
								await fill("environment-edit-name", draftName)
								await openSetup()
								await fill("environment-edit-script", script)
								const documentTime = await evaluate<number>("performance.timeOrigin")
								await signOut()
								await evaluate(`(() => {
									for (const value of ["hidden", "visible"]) {
										Object.defineProperty(document, "visibilityState", { configurable: true, value })
										document.dispatchEvent(new Event("visibilitychange"))
									}
									Reflect.deleteProperty(document, "visibilityState")
								})()`)
								await until(
									() =>
										evaluate<boolean>('document.activeElement?.id === "environment-sign-in-key"'),
									"sign-in for the expired session on return to the editor",
								)
								expect(writes).toEqual([])
								expect(await evaluate<string>("location.pathname")).toBe(path)
								await signIn(TEST_API_KEY)
								await until(
									() =>
										evaluate<boolean>(
											'document.activeElement?.getAttribute("aria-label") === "Environment editor"',
										),
									"focus back in the untouched Environment edit",
								)
								await signOut()
								await click("Save changes")
								await until(
									() =>
										evaluate<boolean>(
											'location.pathname === "/sign-in" || document.querySelector("#environment-sign-in-key") !== null',
										),
									"the sign-in prompt after the refused Environment write",
								)
								expect(await evaluate<string>("location.pathname")).toBe(path)
								await sees("Your Environment draft is still here.")
								const latest = await owner.environments.update(environment.id, {
									version: environment.version,
									description: "Owner checked the workspace.",
								})
								await signIn("rejected-test-key")
								await sees("That key was not accepted.")
								expect(writes.map(({ status }) => status)).toEqual([401])
								holdRefresh = true
								await signIn(TEST_API_KEY)
								try {
									await until(() => startedRefresh, "the authenticated latest Environment read")
									await sees("Checking the latest Environment")
									expect(
										await evaluate<boolean>(
											`!![...document.querySelectorAll('main button')].find(button => button.textContent === 'Save changes' && !button.disabled)`,
										),
									).toBe(false)
									expect(writes).toHaveLength(1)
								} finally {
									releaseRead.resolve()
								}
								await sees(`Use v${latest.version} as the base`)
								await until(
									() =>
										evaluate<boolean>(
											'document.activeElement?.getAttribute("aria-label") === "Environment editor"',
										),
									"keyboard focus back in the Environment editor",
								)
								expect(
									await evaluate<string>('document.getElementById("environment-edit-name").value'),
								).toBe(draftName)
								expect(
									await evaluate<string>(
										'document.getElementById("environment-edit-script").value',
									),
								).toBe(script)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentTime)
								expect(writes).toHaveLength(1)
								await click(`Use v${latest.version} as the base`)
								await click("Save changes")
								await until(() => writes.length === 2, "the second save")
								const saved = await until(async () => {
									const current = await owner.environments.retrieve(environment.id)
									return current.version === latest.version + 1 ? current : undefined
								}, "the exact next Environment version")
								expect(saved).toMatchObject({
									name: draftName,
									description: latest.description,
									config: { setup: { script } },
								})
								expect(writes[1]?.body).toMatchObject({ version: latest.version, name: draftName })
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main h1')?.textContent === ${JSON.stringify(draftName)} && document.querySelector('#environment-edit-name') === null`,
										),
									"the saved Environment without a retry",
								)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentTime)
								expect(writes).toHaveLength(2)
								expect(await owner.environments.retrieve(environment.id)).toEqual(saved)
							}),
						)
					} finally {
						releaseRead.resolve()
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"starts an Automation with the reviewed Environment and keeps a draft when the linked Environment is archived",
	{ timeout: 90_000, tags: ["acceptance"] },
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
						const environment = await owner.environments.create({ name: "Reading room workspace" })
						const other = await owner.environments.create({ name: "Review workspace" })
						const agent = await owner.agents.create({
							name: "Reading list assistant",
							model: "gpt-4o-mini",
						})
						const draft = (id: string) =>
							`/automations/new?${new URLSearchParams({ environment: id })}`
						const name = "Review the weekly reading list"
						const task = "Check the reading list for missing entries."
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const click = (name: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("main a, main button")].some(control => {
										if (control.matches(":disabled") || control.textContent.trim() !== ${JSON.stringify(name)}) return false
										control.click()
										return true
									})`),
										name,
									)
								const fill = async (id: string, text: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
										const input = document.getElementById(${JSON.stringify(id)})
										if (!input || input.disabled) return false
										input.focus()
										return document.activeElement === input
									})()`),
										id,
									)
									await send("Input.insertText", { text })
								}
								const selected = (id: string, label: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
										const choice = document.getElementById("workspace-environment")
										return choice?.value === ${JSON.stringify(id)} && choice.selectedOptions[0]?.textContent === ${JSON.stringify(label)}
									})()`),
										`the ${label} Environment in the draft`,
									)
								const createReady = () =>
									evaluate<boolean>(`[...document.querySelectorAll("main button")]
									.some(button => button.textContent.trim() === "Create automation" && !button.disabled)`)

								await send("Page.navigate", { url: `${origin}/environments/${environment.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Use in new automation")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname + location.search === ${JSON.stringify(draft(environment.id))}`,
										),
									"the linked Automation draft",
								)
								await selected(environment.id, environment.name)
								await fill("automation-name", name)
								await fill("automation-message", task)
								expect((await owner.automations.list()).data).toEqual([])
								expect((await owner.sessions.list()).data).toEqual([])
								await click("Create automation")
								const automation = await until(
									async () =>
										(await owner.automations.list()).data.find((item) => item.name === name),
									"the Automation saved from the Environment",
								)
								expect(await owner.automations.retrieve(automation.id)).toMatchObject({
									environment_id: environment.id,
									agent: { id: agent.id, version: agent.version },
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: task }] },
									],
								})
								expect((await owner.sessions.list()).data).toEqual([])
								await click("Run now")
								const run = await until(
									async () =>
										(await owner.automations.runs.list(automation.id)).data.find(
											(item) => item.session_id !== null,
										),
									"the Session started by the Automation",
								)
								assert.ok(run.session_id)
								expect(await owner.sessions.retrieve(run.session_id)).toMatchObject({
									environment_id: environment.id,
									agent: { id: agent.id, version: agent.version },
								})

								await owner.environments.archive(other.id, { version: other.version })
								await send("Page.navigate", { url: origin + draft(other.id) })
								await fill("automation-name", "An unsaved review")
								await fill("automation-message", task)
								await until(
									() =>
										evaluate<boolean>(`document.querySelector("main")?.innerText.includes(
									"The selected environment is no longer available. Choose another."
								)`),
									"the archived Environment is refused in the draft",
								)
								expect(await createReady()).toBe(false)
								expect((await owner.automations.list()).data.map(({ id }) => id)).toEqual([
									automation.id,
								])
								await evaluate(`(() => {
									const choice = document.getElementById("workspace-environment")
									choice.value = ${JSON.stringify(environment.id)}
									choice.dispatchEvent(new Event("change", { bubbles: true }))
								})()`)
								await selected(environment.id, environment.name)
								await until(createReady, "the reviewed replacement enables the existing draft")
								expect(
									await evaluate<string>(`document.getElementById("automation-message").value`),
								).toBe(task)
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
	"opens the Automation blocking an Environment or Agent archive and resolves the Environment dependency",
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
						const environment = await owner.environments.create({ name: "Reading room workspace" })
						const replacement = await owner.environments.create({ name: "Review workspace" })
						const agent = await owner.agents.create({
							name: "Reading list assistant",
							model: "gpt-4o-mini",
						})
						const { id: oldSessionId } = await owner.sessions.create({
							agent: agent.id,
							environment_id: environment.id,
							title: "Previous reading review",
						})
						const oldSession = await owner.sessions.retrieve(oldSessionId)
						const automation = await owner.automations.create(
							{
								name: "Reading list review",
								agent: { type: "agent", id: agent.id, version: agent.version },
								environment_id: environment.id,
								initial_events: [
									{
										type: "user.message",
										content: [{ type: "text", text: "Review the reading list." }],
									},
								],
							},
							{ idempotencyKey: "reading-list-archive-dependency" },
						)
						const paused = await owner.automations.pause(automation.id)
						const path = "/environments/" + environment.id
						const automationPath = "/automations/" + automation.id
						const archiveRequests: Array<{ version: string | null; status: number }> = []
						await withDashboard(
							async (input, init) => {
								const request = new Request(input, init)
								const response = await apiFetch(request)
								const url = new URL(request.url)
								if (request.method === "POST" && url.pathname === "/v1" + path + "/archive") {
									archiveRequests.push({
										version: url.searchParams.get("version"),
										status: response.status,
									})
								}
								return response
							},
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
									const see = (text: string) =>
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
												evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
												if (button.matches(':disabled') || !button.getClientRects().length ||
													button.textContent.trim() !== ${JSON.stringify(label)}) return false
												button.click()
												return true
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
									const atRoute = (expected: string) =>
										until(
											() => evaluate<boolean>(`location.pathname === ${JSON.stringify(expected)}`),
											expected,
										)
									const blockerLink = `[...document.querySelectorAll('main a')].find(link =>
										link.textContent.trim() === 'Open blocking Automation' && link.getAttribute('href') === ${JSON.stringify(automationPath)})`
									const followBlocker = async () => {
										await until(
											() =>
												evaluate<boolean>(`Boolean((${blockerLink})?.getClientRects().length) &&
													(${blockerLink}) === document.activeElement`),
											"focus on the exact blocking Automation link",
										)
										await send("Input.dispatchKeyEvent", {
											type: "keyDown",
											key: "Enter",
											code: "Enter",
											text: "\r",
											windowsVirtualKeyCode: 13,
										})
										await send("Input.dispatchKeyEvent", {
											type: "keyUp",
											key: "Enter",
											code: "Enter",
											windowsVirtualKeyCode: 13,
										})
										await atRoute(automationPath)
										await see(automation.name)
									}
									const review = async (name: string, version: number) => {
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector("main h1")?.textContent.trim() === ${JSON.stringify(name)}`,
												),
											name,
										)
										await see(`v${version}`)
										await click("Archive")
										await see(`Archive ${name} (v${version})?`)
										await focused("Cancel")
									}
									await send("Page.navigate", { url: origin + path })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await review(environment.name, environment.version)
									await see("New Sessions will need a different Environment.")
									expect(archiveRequests).toEqual([])
									expect(
										await evaluate<boolean>("document.documentElement.scrollWidth === innerWidth"),
									).toBe(true)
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
									expect((await owner.environments.retrieve(environment.id)).archived_at).toBeNull()

									await review(environment.name, environment.version)
									const updated = await owner.environments.update(environment.id, {
										name: "Reading room with private access",
										version: environment.version,
									})
									await click("Archive environment")
									await see("Environment version does not match")
									await see(updated.name)
									expect(await evaluate<boolean>(`Boolean(${blockerLink})`)).toBe(false)
									expect(archiveRequests).toEqual([
										{ version: String(environment.version), status: 409 },
									])
									expect(await owner.environments.retrieve(environment.id)).toEqual(updated)

									await review(updated.name, updated.version)
									await click("Archive environment")
									await see("An Automation still uses this Environment.")
									expect(archiveRequests.at(-1)).toEqual({
										version: String(updated.version),
										status: 409,
									})
									expect(await owner.environments.retrieve(environment.id)).toEqual(updated)
									await followBlocker()
									await click("Edit")
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const field = [...document.querySelectorAll('label')].find(label =>
												label.textContent.trim() === 'Environment')?.control
											const id = ${JSON.stringify(replacement.id)}
											if (!field || field.matches(':disabled') || ![...field.options].some(option => option.value === id)) return false
											field.value = id
											field.dispatchEvent(new Event('change', { bubbles: true }))
											return true
										})()`),
										"the replacement Environment in the blocking Automation editor",
									)
									await click("Save")
									const moved = await until(async () => {
										const saved = await owner.automations.retrieve(automation.id)
										return saved.environment_id === replacement.id ? saved : undefined
									}, "the saved replacement Environment")
									expect(moved.revision).toBe(paused.revision + 1)
									await see(replacement.name)
									await evaluate("history.back()")
									await atRoute(path)
									await review(updated.name, updated.version)
									await click("Archive environment")
									await see("Archived")
									expect(archiveRequests).toEqual([
										{ version: String(environment.version), status: 409 },
										{ version: String(updated.version), status: 409 },
										{ version: String(updated.version), status: 200 },
									])
									const archived = await owner.environments.retrieve(environment.id)
									expect(archived.archived_at).not.toBeNull()
									expect(archived.version).toBe(updated.version)
									expect(await owner.sessions.retrieve(oldSession.id)).toEqual(oldSession)
									expect(await owner.automations.retrieve(automation.id)).toEqual(moved)
									expect(moved).toMatchObject({ environment_id: replacement.id, status: "paused" })
									expect(
										await evaluate<boolean>(
											`[...document.querySelectorAll('main a')].some(link =>
												['Start session', 'Use in new automation'].includes(link.textContent.trim()))`,
										),
									).toBe(false)

									await send("Page.navigate", { url: origin + "/agents/" + agent.id })
									await click("Archive")
									await click("Archive agent")
									await see("An Automation still uses this Agent.")
									await followBlocker()
									expect((await owner.agents.retrieve(agent.id)).archived_at).toBeNull()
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
	"shows the setup failure and refreshes the saved environment after a rebuild",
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
						const environment = await owner.environments.create({
							name: "Build tools",
							config: {
								type: "cloud",
								networking: { type: "unrestricted" },
								setup: { script: "make" },
							},
						})
						const path = `/environments/${environment.id}`
						let rebuilds = 0
						const status = () => {
							const times = {
								started_at: "2026-01-01T00:00:00Z",
								finished_at: "2026-01-01T00:01:00Z",
							}
							return rebuilds === 0
								? {
										...times,
										state: "failed",
										error_code: "script",
										log_tail: "make: dependency missing",
									}
								: { ...times, state: "ready" }
						}
						const browserFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const pathname = new URL(request.url).pathname
							if (pathname === `/v1${path}/rebuild` && request.method === "POST") {
								rebuilds += 1
								return Response.json(status())
							}
							const response = await apiFetch(request)
							if (pathname !== `/v1${path}` || !response.ok || request.method !== "GET") {
								return response
							}
							return Response.json({ ...environment, build: status() })
						}
						await withDashboard(browserFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								await send("Page.navigate", { url: origin + path })
								await enterDashboardKey(browser, TEST_API_KEY)
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(
												`[...document.querySelectorAll('main button')].some(button=>{if(button.disabled || button.textContent.trim()!==${JSON.stringify(label)})return false;button.click();return true})`,
											),
										label,
									)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('main')?.innerText.includes('make: dependency missing')",
										),
									"setup failure",
									5000,
								)
								await click("Rebuild")
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('main')?.innerText.includes('Ready') && !document.querySelector('main').innerText.includes('dependency missing')",
										),
									"successful rebuild",
									5000,
								)
								expect(rebuilds).toBe(1)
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
