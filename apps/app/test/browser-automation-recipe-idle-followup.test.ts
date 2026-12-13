import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "../../api/test/workerd/FakeOpenAIResponsesServer.ts"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const task = "Record that large exports can appear to stall."
const later = "Record that the export completed."
const followup = "Review your last result and note any follow-up that still needs attention."
const acknowledgment = "I recorded the export observation."
const answer = "No follow-up remains for this export."

it.skipIf(!required && !chrome)(
	"publishes an idle follow-up from the Dashboard and messages each native Session once",
	{ tags: ["acceptance"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const model = await startFakeOpenAIResponsesServer(({ lastUserText }) => {
			if (lastUserText === task || lastUserText === later) {
				return { kind: "reply", text: acknowledgment, inputTokens: 9 }
			}
			if (lastUserText === followup) {
				return { kind: "reply", text: answer, inputTokens: 12 }
			}
			return { kind: "http_error", status: 400, message: "Unexpected Session message." }
		})
		try {
			const worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				oauthProviderUrl: "http://127.0.0.1:1",
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const sdk = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: worker.baseUrl,
				apiKey: TEST_API_KEY,
			})
			try {
				const [agent, environment] = await Promise.all([
					sdk.agents.create({ name: "Export observer", harness: "pi", model: "gpt-4o-mini" }),
					sdk.environments.create({ name: "Export workspace" }),
				])
				const idleAt = (id: string, turn: number) =>
					expect
						.poll(() => sdk.sessions.retrieve(id), { timeout: 90_000, interval: 500 })
						.toMatchObject({ status: "idle", turn })
				const history = async (id: string) => {
					const { data } = await sdk.sessions.events.list(id, { limit: 100 })
					return {
						messages: data.flatMap((event) =>
							event.type === "user.message"
								? event.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
								: [],
						),
						turnTokens: data
							.filter((event) => event.type === "session.status_idle")
							.map(({ usage }) => usage?.input_tokens),
					}
				}
				const forward: typeof fetch = (input, init) => {
					const request = new Request(input, init)
					const { pathname, search } = new URL(request.url)
					return fetch(new Request(worker.baseUrl + pathname + search, request))
				}
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { click, fill, text } = connectionControls(browser)
							const name = "Follow up on an idle Session"
							await browser.send("Page.navigate", {
								url: origin + "/automations/new?mode=recipes",
							})
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await click("Choose Follow up on an idle Session")
							await text("The message can start a Session model turn")
							await click("Use recipe")
							await click("Create automation")
							const automation = await until(
								async () =>
									(await sdk.automations.list()).data.find((entry) => entry.name === name),
								"the published idle follow-up",
							)
							expect(await sdk.automations.retrieve(automation.id)).toMatchObject({
								agent: null,
								environment_id: null,
								platform_triggers: [
									{ event: "session.status_idled", dedupe: "{{trigger.body.resource.id}}" },
								],
							})
							await until(
								() =>
									browser.evaluate<boolean>(
										`location.pathname === ${JSON.stringify(`/automations/${automation.id}`)}`,
									),
								"the dashboard on the published Automation",
							)

							const listRuns = () =>
								sdk.automations.runs.list(automation.id).then(({ data }) => data)
							const followupRun = async (session: string, previous?: string) => {
								const completed = await until(
									async () =>
										(await listRuns()).find(
											({ id, status }) =>
												id !== previous && !["queued", "running", "waiting"].includes(status),
										),
									"the completed platform follow-up",
									90_000,
								)
								const receipt = await sdk.automationRuns.retrieve(completed.id)
								expect(receipt).toMatchObject({
									status: "succeeded",
									trigger: { type: "platform" },
									session_id: null,
									steps: [
										{ node: "read", exit: "out", output: { session } },
										{ node: "has_session", exit: "case_1" },
										{ node: "follow_up", exit: "out", output: { session_id: session } },
										{ node: "done" },
									],
									result: "Sent the follow-up message.",
								})
								expect(
									receipt.steps?.every(
										({ input_tokens, output_tokens }) =>
											input_tokens === undefined && output_tokens === undefined,
									),
								).toBe(true)
								return receipt
							}

							await browser.send("Page.navigate", {
								url:
									origin +
									"/sessions/new?" +
									new URLSearchParams({
										agent: agent.id,
										agent_version: String(agent.version),
										environment: environment.id,
									}),
							})
							await fill("#session-task", task)
							await click("Start session")
							const first = await until(
								async () => (await sdk.sessions.list()).data[0],
								"the Session opened from the Dashboard",
							)
							const run = await followupRun(first.id)
							await idleAt(first.id, 2)
							await browser.send("Page.navigate", { url: origin + "/sessions/" + first.id })
							await text(answer)
							await expect
								.poll(() => history(first.id))
								.toEqual({
									messages: [task, followup],
									turnTokens: [9, 12],
								})

							// An independent user message causes another idle event without the workflow's origin.
							await sdk.sessions.events.send(first.id, { events: [userMessage(later)] })
							await idleAt(first.id, 3)
							const second = await sdk.sessions.create({
								agent: agent.id,
								environment_id: environment.id,
								initial_events: [userMessage(task)],
							})
							const other = await followupRun(second.id, run.id)
							await idleAt(second.id, 2)
							await expect
								.poll(() => history(first.id))
								.toEqual({
									messages: [task, followup, later],
									turnTokens: [9, 12, 9],
								})
							await expect
								.poll(() => history(second.id))
								.toEqual({
									messages: [task, followup],
									turnTokens: [9, 12],
								})
							expect((await listRuns()).map(({ id }) => id).sort()).toEqual(
								[run.id, other.id].sort(),
							)
							expect(model.requests.map(({ lastUserText }) => lastUserText)).toEqual([
								task,
								followup,
								later,
								task,
								followup,
							])
							expect((await sdk.sessions.list()).data.map(({ id }) => id).sort()).toEqual(
								[first.id, second.id].sort(),
							)
							await browser.send("Page.navigate", {
								url: origin + "/automations/" + automation.id + "/runs/" + run.run,
							})
							await text("Sent the follow-up message.")
						}),
					TEST_API_KEY,
					worker.baseUrl,
				)
			} finally {
				await sdk.close()
				await worker.stop()
			}
		} finally {
			await model.close()
		}
	},
)
