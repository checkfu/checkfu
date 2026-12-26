import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { OTHER_KEY } from "../session-scope.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { memberKey } from "./helpers/MemberKey.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"sends a message only under the key its tab was opened with",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the dashboard authentication journey.")
		const model = "other-key-fixture"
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
						const messages = async () => {
							const { data } = await owner.sessions.events.list(session.id, { limit: 100 })
							return data.flatMap((event) =>
								event.type === "user.message"
									? event.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
									: [],
							)
						}
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (first) => {
								const composer = () =>
									first.evaluate<string | null>(
										`document.querySelector('textarea[aria-label="Message"]')?.value ?? null`,
									)
								const write = async (text: string) => {
									await first.evaluate<void>(
										`document.querySelector('textarea[aria-label="Message"]').focus()`,
									)
									await first.send("Input.insertText", { text })
									await until(async () => (await composer()) === text, "the written message")
								}
								const press = () =>
									first.evaluate<void>(
										`[...document.querySelectorAll('main button')].find(button => button.textContent.trim() === "Send").click()`,
									)

								await first.send("Page.navigate", { url: `${origin}/sessions/${session.id}` })
								await enterDashboardKey(first, TEST_API_KEY)
								await first.evaluate<void>(
									`document.querySelector('main button[type="submit"]').click()`,
								)
								await until(async () => (await composer()) === "", "the Session composer")

								const second = await first.openTab(`${origin}/agents`)
								const signInAgain = async (key: string) => {
									expect(
										await second.evaluate<number>(
											`fetch("/auth/sign-in", { method: "POST", body: new URLSearchParams({ key: ${JSON.stringify(key)} }) }).then(response => response.status)`,
										),
									).toBe(204)
								}
								await until(
									() => second.evaluate<boolean>(`!!document.querySelector("main h1")`),
									"the second tab",
								)

								await first.send("Page.bringToFront")
								await write("Sent under the same key")
								await second.send("Page.bringToFront")
								await signInAgain(TEST_API_KEY)
								const same = await first.evaluate<number>("performance.timeOrigin")
								await first.send("Page.bringToFront")
								await new Promise((resolve) => {
									setTimeout(resolve, 1000)
								})
								expect(await composer()).toBe("Sent under the same key")
								expect(await first.evaluate<number>("performance.timeOrigin")).toBe(same)
								await press()
								await until(
									async () => (await messages()).includes("Sent under the same key"),
									"the message under the same key",
								)
								await until(async () => (await composer()) === "", "the cleared composer")

								// Another tab can sign in while this one stays in front, in a window of its own.
								const signInBehind = (key: string) =>
									first.evaluate(
										`fetch("/auth/sign-in", { method: "POST", body: new URLSearchParams({ key: ${JSON.stringify(key)} }) }).then(() => null)`,
									)
								const says = () =>
									first.evaluate<boolean>(
										`document.querySelector("main").innerText.includes(${JSON.stringify(OTHER_KEY)})`,
									)
								const count = (path: string, status: number) =>
									first.evaluate<number>(
										`performance.getEntriesByType("resource").filter(({ name, responseStatus }) => new URL(name).pathname === ${JSON.stringify(path)} && responseStatus === ${status}).length`,
									)

								await write("Written under the first key")
								const opened = await first.evaluate<number>("performance.timeOrigin")
								await signInBehind(other)
								for (const refused of [1, 2]) {
									await until(
										() =>
											first.evaluate<boolean>(
												`![...document.querySelectorAll('main button')].find(button => button.textContent.trim() === "Send").disabled`,
											),
										"Send",
									)
									await press()
									await until(
										async () =>
											(await count(`/v1/sessions/${session.id}/events`, 412)) === refused &&
											(await says()),
										`refusal ${refused}`,
									)
									expect(await composer()).toBe("Written under the first key")
								}
								expect(await messages()).toEqual(["Sent under the same key"])
								expect(await first.evaluate<number>("performance.timeOrigin")).toBe(opened)

								await second.send("Page.bringToFront")
								await first.send("Page.bringToFront")
								await until(
									async () =>
										(await first.evaluate<number>("performance.timeOrigin")) !== opened &&
										(await composer()) !== null,
									"the Session loaded afresh on the return",
								)
								expect(await composer()).toBe("")

								await signInBehind(TEST_API_KEY)
								await first.send("Page.navigate", { url: `${origin}/vaults/new` })
								const name = () =>
									first.evaluate<string | null>(
										`document.querySelector("main form input")?.value ?? null`,
									)
								await until(async () => (await name()) === "", "the vault form")
								await first.evaluate<void>(`document.querySelector("main form input").focus()`)
								await first.send("Input.insertText", { text: "Team" })
								const formOpened = await first.evaluate<number>("performance.timeOrigin")
								await signInBehind(other)
								const checks = await count("/auth/session", 204)
								await first.evaluate<void>(`document.querySelector("main form").requestSubmit()`)
								await until(
									async () => (await count("/auth/session", 204)) > checks && (await says()),
									"the refused vault",
								)
								expect(await name()).toBe("Team")
								expect(await first.evaluate<number>("performance.timeOrigin")).toBe(formOpened)
								expect((await owner.vaults.list()).data).toEqual([])

								await first.evaluate<void>(
									`document.querySelector('nav a[href="/agents"]').click()`,
								)
								await until(
									async () =>
										(await first.evaluate<number>("performance.timeOrigin")) !== formOpened &&
										(await first.evaluate<string | undefined>(
											`document.querySelector("main h1")?.innerText`,
										)) === "Agents",
									"the next page loaded afresh",
								)
								expect(await first.evaluate<string>("location.pathname")).toBe("/agents")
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
