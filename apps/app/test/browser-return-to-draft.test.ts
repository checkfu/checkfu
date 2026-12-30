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

it.skipIf(!required && !chrome)(
	"asks for a sign-in over an unsent message when its tab is opened again",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const model = "return-to-draft-fixture"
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
						const path = `/sessions/${session.id}`
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (first) => {
								const composer = () =>
									first.evaluate<string | null>(
										`document.querySelector('textarea[aria-label="Message"]')?.value ?? null`,
									)
								const press = (label: string) =>
									first.evaluate<void>(
										`[...document.querySelectorAll('main button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`,
									)
								await first.send("Page.navigate", { url: origin + path })
								await enterDashboardKey(first, TEST_API_KEY)
								await press("Sign in")
								await until(async () => (await composer()) === "", "the Session composer")
								await first.evaluate<void>(
									`document.querySelector('textarea[aria-label="Message"]').focus()`,
								)
								await first.send("Input.insertText", { text: "Not sent yet" })
								await until(async () => (await composer()) === "Not sent yet", "the draft")

								const second = await first.openTab(`${origin}/agents`)
								await until(
									() => second.evaluate<boolean>(`!!document.querySelector("main h1")`),
									"the second tab",
								)
								await second.evaluate(
									`fetch("/auth/sign-out", { method: "POST" }).then(() => null)`,
								)
								await first.send("Page.bringToFront")
								await until(
									() =>
										first.evaluate<boolean>(`!!document.querySelector('main input[name="key"]')`),
									"the sign-in over the Session",
								)
								expect(
									await first.evaluate<string>("document.querySelector('main').innerText"),
								).toContain("Your draft is still here.")
								expect(
									await first.evaluate<boolean>(
										`window.dispatchEvent(new Event("beforeunload", { cancelable: true }))`,
									),
								).toBe(false)
								expect(await first.evaluate<string>("location.pathname")).toBe(path)

								await first.evaluate<void>(
									`document.querySelector('main input[name="key"]').focus()`,
								)
								await first.send("Input.insertText", { text: TEST_API_KEY })
								await press("Sign in")
								await until(async () => (await composer()) === "Not sent yet", "the draft again")
								await press("Send")
								await until(async () => {
									const { data } = await owner.sessions.events.list(session.id, { limit: 100 })
									return data.some((event) => event.type === "user.message")
								}, "the sent message")
								await until(async () => (await composer()) === "", "the cleared composer")
								await first.evaluate<void>(
									`document.querySelector('nav a[href="/agents"]').click()`,
								)
								await until(
									() =>
										first.evaluate<boolean>(
											`document.querySelector("main h1")?.innerText === "Agents"`,
										),
									"the next page",
								)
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
