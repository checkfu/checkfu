import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startScriptedCustomHarnessServer } from "../../api/test/workerd/ScriptedCustomHarnessServer.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"starts the first Session with an inline Agent on the chosen harness",
	{ tags: ["acceptance"], timeout: 240_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const task = "Confirm tomorrow’s reading room is ready."
		const instructions = "Answer in a single sentence."
		const model = "reading-room-runner"
		const reply = "The reading room is ready for tomorrow."
		const harness = await startScriptedCustomHarnessServer((request) => ({
			version: 1,
			...(request.input === task && request.model === model
				? { type: "reply", text: reply }
				: { type: "error" }),
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			const unused = "http://127.0.0.1:1"
			worker = await startAlchemyDev(unused, unused, undefined, {
				customHarness: harness.registration,
				oauthProviderUrl: unused,
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { baseUrl } = worker
			const sdk = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: baseUrl,
				apiKey: TEST_API_KEY,
			})
			const searches: Array<string | null> = []
			const forward: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search, searchParams } = new URL(request.url)
				if (request.method === "GET" && pathname === "/v1/models") {
					searches.push(searchParams.get("harness"))
				}
				return fetch(new Request(baseUrl + pathname + search, request))
			}
			try {
				expect((await sdk.agents.list()).data).toEqual([])
				expect((await sdk.environments.list()).data).toEqual([])
				expect((await sdk.sessions.list()).data).toEqual([])
				const [customSuggestion] = (await sdk.models.list({ harness: "custom", limit: 1 })).data
				assert.ok(customSuggestion)
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const { click, choose, fill, text } = connectionControls(browser)
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: false,
							})
							await send("Page.navigate", { url: origin })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await openDashboardLink(evaluate, "/sessions/new")
							await text("Create your first agent")
							await fill("#session-task", task)
							await fill("#session-setup-agent", "Reading room assistant")
							await fill("#session-setup-instructions", instructions)
							await fill("#session-setup-model", "gpt-4o-mini")
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById('session-setup-harness')?.value === 'pi'`,
									),
								"the harness choice in the first Agent setup",
								5000,
							)
							await click("Browse models")
							await until(
								() => searches.includes("pi"),
								"the initial harness-specific model search",
							)
							await choose("session-setup-harness", "custom")
							await until(
								() => searches.includes("custom"),
								"the new harness-specific model search",
							)
							expect(
								await evaluate<string>("document.getElementById('session-setup-model')?.value"),
							).toBe("")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Model suggestions"] button')?.textContent.trim() === ${JSON.stringify(customSuggestion.id)}`,
									),
								"the selected harness’s model suggestions",
							)
							await fill("#session-setup-model", model)
							await click("Create agent")
							const agent = await until(
								async () => (await sdk.agents.list()).data[0],
								"the first saved Agent",
							)
							expect((await sdk.agents.list()).data.map(({ id }) => id)).toEqual([agent.id])
							expect(await sdk.agents.retrieve(agent.id)).toMatchObject({
								name: "Reading room assistant",
								harness: "custom",
								model: { id: model },
								system: instructions,
								version: 1,
							})
							await text("Create your first environment")
							await fill("#session-setup-environment", "Reading room")
							await click("Create environment")
							await text("Workspace")
							expect(await evaluate<string>("document.getElementById('session-task').value")).toBe(
								task,
							)
							await click("Start session")
							const session = await until(
								async () => (await sdk.sessions.list()).data[0],
								"the first saved Session",
							)
							const environments = (await sdk.environments.list()).data
							expect(environments).toHaveLength(1)
							const [environment] = environments
							assert.ok(environment)
							expect(environment.name).toBe("Reading room")
							expect(await sdk.sessions.retrieve(session.id)).toMatchObject({
								agent: { id: agent.id, version: 1 },
								environment_id: environment.id,
							})
							await until(
								() =>
									evaluate<boolean>(
										`location.pathname === ${JSON.stringify("/sessions/" + session.id)} &&
									document.querySelector('[aria-label="Session transcript"]')?.textContent.includes(${JSON.stringify(reply)}) === true`,
									),
								"the first reply in the same dashboard",
							)
							const committed = await until(async () => {
								const { data } = await sdk.sessions.events.list(session.id)
								return data.some(
									(event) =>
										event.type === "session.status_idle" &&
										event.turn === 1 &&
										event.stop_reason.type === "end_turn",
								)
									? data
									: undefined
							}, "the first committed turn")
							expect(committed).toEqual(
								expect.arrayContaining([
									expect.objectContaining({
										type: "user.message",
										content: [{ type: "text", text: task }],
									}),
									expect.objectContaining({
										type: "agent.message",
										content: [{ type: "text", text: reply }],
									}),
								]),
							)
							expect(harness.calls).toMatchObject([
								{ session_id: session.id, model, input: task, system: instructions },
							])
						}),
					TEST_API_KEY,
				)
			} finally {
				await sdk.close()
			}
		} finally {
			try {
				await worker?.stop()
			} finally {
				await harness.close()
			}
		}
	},
)
