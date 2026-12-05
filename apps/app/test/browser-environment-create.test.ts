import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"keeps the standalone Environment draft after sign-in and retrieves an accepted create without sending it again",
	{ timeout: 90_000, tags: ["acceptance", "browser-environment-create-signin"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const releaseCreate = Promise.withResolvers<void>()
					const statuses: Array<number> = []
					let acceptedId: string | undefined
					let authenticatedReceiptReads = 0
					const dashboardFetch: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						const path = new URL(request.url).pathname
						if (
							request.method === "GET" &&
							path === "/v1/environments/" + acceptedId &&
							request.headers.has("authorization")
						) {
							authenticatedReceiptReads++
						}
						const response = await apiFetch(request)
						if (request.method !== "POST" || path !== "/v1/environments") {
							return response
						}
						statuses.push(response.status)
						if (!response.ok) {
							return response
						}
						const { id } = (await response.json()) as { id: string }
						acceptedId = id
						await releaseCreate.promise
						return Response.json({ id, type: "environment", pending: true }, { status: 202 })
					}
					try {
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button, main a')].some(control => {
											if (control.matches(':disabled') || control.getClientRects().length === 0 || control.textContent.trim() !== ${JSON.stringify(label)}) return false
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
								const signOut = async () =>
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out", { method: "POST" }).then(r => r.status)',
										),
									).toBe(204)
								const signIn = async () => {
									await fill("environment-create-sign-in-key", TEST_API_KEY)
									await click("Sign in")
								}
								const draft = { name: "Reading room workspace", description: "Review new titles." }
								await send("Page.navigate", { url: origin + "/environments/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await fill("environment-name", draft.name)
								await fill("environment-description", draft.description)
								const documentStart = await evaluate<number>("performance.timeOrigin")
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
										evaluate<boolean>(
											'document.activeElement?.id === "environment-create-sign-in-key"',
										),
									"sign-in for the expired session on return to the draft",
								)
								expect(statuses).toEqual([])
								expect(await evaluate<string>("location.pathname")).toBe("/environments/new")
								await signIn()
								await until(
									() => evaluate<boolean>('document.activeElement?.id === "environment-name"'),
									"focus back in the untouched draft after returning to the tab",
								)
								await signOut()
								await click("Create environment")
								await until(
									() =>
										evaluate<boolean>(
											'location.pathname === "/sign-in" || document.activeElement?.id === "environment-create-sign-in-key"',
										),
									"the sign-in prompt for a refused Environment create",
								)
								expect(await evaluate<string>("location.pathname")).toBe("/environments/new")
								expect(statuses).toEqual([401])
								await signIn()
								await until(
									() => evaluate<boolean>('document.activeElement?.id === "environment-name"'),
									"focus back in the Environment draft",
								)
								expect(
									await evaluate<string>('document.getElementById("environment-name").value'),
								).toBe(draft.name)
								expect(
									await evaluate<string>(
										'document.getElementById("environment-description").value',
									),
								).toBe(draft.description)
								expect(statuses).toEqual([401])
								await click("Create environment")
								const id = await until(() => acceptedId, "the accepted Environment identifier")
								await signOut()
								releaseCreate.resolve()
								await until(
									() =>
										evaluate<boolean>(
											'document.activeElement?.id === "environment-create-sign-in-key" && document.querySelector("main").innerText.includes("Your Environment was accepted.")',
										),
									"sign-in for the accepted Environment",
								)
								expect(authenticatedReceiptReads).toBe(0)
								await signIn()
								await until(() => authenticatedReceiptReads === 1, "the automatic receipt read")
								await click("Open environment")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/environments/" + id)} && document.querySelector('main h1')?.textContent === ${JSON.stringify(draft.name)}`,
										),
									"the saved Environment in the original tab",
								)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
								expect(statuses).toHaveLength(2)
								expect(await owner.environments.retrieve(id)).toMatchObject({
									...draft,
									version: 1,
								})
								expect(
									(await owner.environments.list()).data.map((environment) => environment.id),
								).toEqual([id])
							}),
						)
					} finally {
						releaseCreate.resolve()
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
