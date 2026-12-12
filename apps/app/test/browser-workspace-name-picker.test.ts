import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"finds older workspace resources while starting and reusing a Session",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				const owner = new Checkfu({
					dangerouslyAllowBrowser: true,
					baseURL: "https://api.test",
					apiKey: TEST_API_KEY,
					fetch: apiFetch,
				})
				const model = "gpt-4o-mini"
				const createAgent = async (name: string) => await owner.agents.create({ name, model })
				const createEnvironment = async (name: string) => await owner.environments.create({ name })
				const agent = yield* Effect.promise(() => createAgent("Reading list guide"))
				const environment = yield* Effect.promise(() => createEnvironment("Reading room %_!"))
				const alternate = yield* Effect.promise(() => createEnvironment("Map room %_!"))
				yield* Effect.forEach(
					Array.from({ length: 100 }, (_, index) => index + 1),
					(index) =>
						Effect.promise(async () => {
							await createAgent(`Guide ${index}`)
							await createEnvironment(`Workspace ${index}`)
						}),
					{ concurrency: 10, discard: true },
				)
				yield* Effect.promise(async () => {
					const firstAgents = await owner.agents.list({ limit: 100, order: "desc" })
					const firstEnvironments = await owner.environments.list({ limit: 100, order: "desc" })
					expect(firstAgents.data.map(({ id }) => id)).not.toContain(agent.id)
					expect(firstEnvironments.data.map(({ id }) => id)).not.toContain(environment.id)
					expect(firstEnvironments.data.map(({ id }) => id)).not.toContain(alternate.id)

					const letEnvironmentThrough = Promise.withResolvers<void>()
					let reviewingEnvironment = false
					const forward: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						if (
							request.method === "GET" &&
							new URL(request.url).pathname === `/v1/environments/${environment.id}`
						) {
							reviewingEnvironment = true
							await letEnvironmentThrough.promise
						}
						return apiFetch(request)
					}
					try {
						await withDashboard(forward, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill, text } = connectionControls(browser)
								const task = "Summarize the reading list."
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + "/sessions/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Session options", "summary")
								await fill("#session-title", "Reading room notes")
								await fill("#session-task", task)

								const key = async (name: "Enter" | "Escape", code: number) => {
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: name,
										code: name,
										windowsVirtualKeyCode: code,
										...(name === "Enter" ? { text: "\r" } : {}),
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: name,
										code: name,
										windowsVirtualKeyCode: code,
									})
								}
								const searchField = (kind: string) => `#workspace-find-${kind}-name`
								const focus = (label: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.textContent.trim() === ${JSON.stringify(label)}`,
											),
										`focus on ${label}`,
									)
								const visibleSelection = (kind: string, id: string, label: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
											const field = document.getElementById(${JSON.stringify("workspace-" + kind)})
											return field?.value === ${JSON.stringify(id)} &&
												field.selectedOptions[0]?.textContent.includes(${JSON.stringify(label)})
										})()`),
										`${label} selected`,
									)
								const find = async (kind: "agent" | "environment", search: string) => {
									const label = kind === "agent" ? "Agent" : "Environment"
									await click(`Find ${label} by name`)
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.id === ${JSON.stringify(searchField(kind).slice(1))}`,
											),
										`focus on ${label} search`,
									)
									await fill(searchField(kind), search)
									await key("Enter", 13)
								}

								await find("agent", "guide")
								await click("Find Environment by name")
								await until(
									() =>
										evaluate<boolean>(
											"document.activeElement?.id === 'workspace-find-environment-name'",
										),
									"focus on Environment search while Agent search stays open",
								)
								expect(
									await evaluate<string>(
										"document.getElementById('workspace-find-agent-name').value",
									),
								).toBe("guide")
								await key("Escape", 27)
								await focus("Find Environment by name")
								await click("More matches")
								expect(
									await evaluate<number>("document.documentElement.scrollWidth"),
								).toBeLessThanOrEqual(390)
								await click("Reading list guide v1")
								await visibleSelection("agent", agent.id, "Reading list guide v1")
								await focus("Find Agent by name")
								await find("environment", "%_!")
								await click(environment.name)
								await until(() => reviewingEnvironment, "the explicit Environment read")
								expect(
									await evaluate<boolean>(
										`[...document.querySelectorAll('main button')].some(button => button.textContent.trim() === 'Start session' && button.disabled)`,
									),
								).toBe(true)
								expect((await owner.sessions.list()).data).toHaveLength(0)
								letEnvironmentThrough.resolve()
								await visibleSelection("environment", environment.id, environment.name)
								await click("Start session")
								const session = await until(
									async () =>
										(await owner.sessions.list()).data.find(
											({ title }) => title === "Reading room notes",
										),
									"the committed Session",
								)
								expect(await owner.sessions.retrieve(session.id)).toMatchObject({
									agent: { id: agent.id, version: 1 },
									environment_id: environment.id,
								})
								const v2 = await owner.agents.update(agent.id, {
									version: 1,
									name: "Revised reading guide",
								})
								expect(v2.version).toBe(2)

								await send("Page.navigate", {
									url: origin + `/sessions/new?from_session=${session.id}`,
								})
								await visibleSelection("agent", agent.id, "Reading list guide v1")
								await visibleSelection("environment", environment.id, environment.name)
								await find("environment", "no matching room")
								await text("No environments match “no matching room”.")
								await key("Escape", 27)
								await focus("Find Environment by name")
								await visibleSelection("environment", environment.id, environment.name)
								await find("environment", "map room")
								await click(alternate.name)
								await visibleSelection("environment", alternate.id, alternate.name)
								await visibleSelection("agent", agent.id, "Reading list guide v1")
								await click("Use first message")
								await until(
									async () =>
										(await evaluate<string>("document.querySelector('#session-task')?.value")) ===
										task,
									"the source task filled into the Session draft",
								)
								expect(
									await evaluate<number>("document.documentElement.scrollWidth"),
								).toBeLessThanOrEqual(390)
								await click("Start session")
								const reused = await until(
									async () =>
										(await owner.sessions.list()).data.find(({ id }) => id !== session.id),
									"the reused Session",
								)
								expect(await owner.sessions.retrieve(reused.id)).toMatchObject({
									agent: { id: agent.id, version: 1 },
									environment_id: alternate.id,
								})
								const reusedMessage = await until(async () => {
									const { data } = await owner.sessions.events.list(reused.id, {
										types: ["user.message"],
									})
									return data.find(({ type }) => type === "user.message")
								}, "the reused Session initial message")
								expect(reusedMessage).toMatchObject({
									content: [{ type: "text", text: task }],
								})
							}),
						)
					} finally {
						letEnvironmentThrough.resolve()
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
