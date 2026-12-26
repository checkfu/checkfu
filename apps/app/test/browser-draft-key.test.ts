import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { memberKey } from "./helpers/MemberKey.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"keeps a Session draft with the key it was written under",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const model = "draft-key-fixture"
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
						const agent = await owner.agents.create({ name: "Reader", model })
						const environment = await owner.environments.create({ name: "Room" })
						const session = await owner.sessions.create({
							agent: agent.id,
							environment_id: environment.id,
							title: "Review",
						})
						const other = await memberKey(apiFetch, "https://api.test")
						const path = `/sessions/${session.id}`
						const draft = "Written under the first key"
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, onEvent, send } = browser
								const questions: Array<unknown> = []
								onEvent("Page.javascriptDialogOpening", (question) => questions.push(question))
								// Survives the load, unlike anything else on the page.
								await send("Page.addScriptToEvaluateOnNewDocument", {
									source: `(() => {
										const look = () => {
											const field = document.querySelector('textarea[aria-label="Message"]')
											if (sessionStorage.watch === "1" && field?.value) sessionStorage.seen = field.value
											requestAnimationFrame(look)
										}
										look()
									})()`,
								})
								const composer = () =>
									evaluate<string | null>(
										`document.querySelector('textarea[aria-label="Message"]')?.value ?? null`,
									)
								const submitKey = () =>
									evaluate<void>(`document.querySelector('main button[type="submit"]').click()`)
								const endSignIn = async () => {
									await evaluate(`fetch("/auth/sign-out", { method: "POST" }).then(() => null)`)
									// The page may already ask for a sign-in by itself, and then has no Send button.
									await evaluate<void>(
										`[...document.querySelectorAll('main button')].find(button => button.textContent.trim() === "Send")?.click()`,
									)
									await until(
										() => evaluate<boolean>(`!!document.querySelector('main input[name="key"]')`),
										"sign-in over the Session",
									)
								}
								const enterKey = async (key: string) => {
									await until(
										() =>
											evaluate<boolean>(
												`(() => { const field = document.querySelector('main input[name="key"]'); field?.focus(); return !!field && document.activeElement === field })()`,
											),
										"the key field",
									)
									await send("Input.insertText", { text: key })
									await submitKey()
								}

								await send("Page.navigate", { url: origin + path })
								await enterDashboardKey(browser, TEST_API_KEY)
								await submitKey()
								await until(async () => (await composer()) === "", "the Session composer")
								await evaluate<void>(
									`document.querySelector('textarea[aria-label="Message"]').focus()`,
								)
								await send("Input.insertText", { text: draft })

								await endSignIn()
								expect(
									await evaluate<string>("document.querySelector('main').innerText"),
								).toContain("Use the same API key to keep what you entered.")
								const opened = await evaluate<number>("performance.timeOrigin")
								await enterKey(TEST_API_KEY)
								await until(async () => (await composer()) === draft, "the draft under its own key")
								expect(await evaluate<number>("performance.timeOrigin")).toBe(opened)

								await endSignIn()
								await evaluate<void>(`sessionStorage.watch = "1"`)
								await enterKey(other)
								await until(
									async () =>
										(await evaluate<number>("performance.timeOrigin")) !== opened &&
										(await composer()) !== null,
									"the Session loaded afresh for another key",
								)
								expect(await composer()).toBe("")
								expect(await evaluate<string | null>(`sessionStorage.getItem("seen")`)).toBeNull()

								await evaluate<void>(
									`document.querySelector('textarea[aria-label="Message"]').focus()`,
								)
								await send("Input.insertText", { text: "Written under the other key" })
								const restored = await evaluate<number>("performance.timeOrigin")
								expect(
									await evaluate<number>(
										`fetch("/auth/sign-in", { method: "POST", body: new URLSearchParams({ key: ${JSON.stringify(TEST_API_KEY)} }) }).then(response => response.status)`,
									),
								).toBe(204)
								await evaluate<void>(
									`void window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))`,
								)
								await until(
									async () =>
										(await evaluate<number>("performance.timeOrigin")) !== restored &&
										(await composer()) !== null,
									"a restored tab loaded afresh for another key",
								)
								expect(await composer()).toBe("")
								expect(questions).toEqual([])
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
