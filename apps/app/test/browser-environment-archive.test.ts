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
