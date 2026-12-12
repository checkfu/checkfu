import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startScriptedMessagesServer } from "../../api/test/workerd/ScriptedMessagesServer.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"starts the first Session with an inline Agent on Pi",
	{ tags: ["acceptance"], timeout: 240_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const task = "Confirm tomorrow’s reading room is ready."
		const instructions = "Answer in a single sentence."
		const model = "claude-sonnet-4-6"
		const reply = "The reading room is ready for tomorrow."
		const provider = await startScriptedMessagesServer(() => ({ text: reply }))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				anthropicBaseUrl: provider.baseUrl,
				oauthProviderUrl: `${provider.baseUrl}/v1/messages`,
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
				const [piSuggestion] = (await sdk.models.list({ harness: "pi", limit: 1 })).data
				assert.ok(piSuggestion)
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const { click, fill, text } = connectionControls(browser)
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
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById('session-setup-harness')?.value === 'pi'`,
									),
								"the Pi harness choice in the first Agent setup",
								5000,
							)
							await click("Browse models")
							await until(() => searches.includes("pi"), "the Pi model search")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Model suggestions"] button')?.textContent.trim() === ${JSON.stringify(piSuggestion.id)}`,
									),
								"the Pi model suggestions",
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
								harness: "pi",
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
				await provider.close()
			}
		}
	},
)
