import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startScriptedMessagesServer } from "../../api/test/workerd/ScriptedMessagesServer.ts"
import {
	TEST_API_KEY,
	TEST_OPENROUTER_KEY,
	startAlchemyDev,
} from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"selects a routed DeepSeek model in Chrome, recalls the first task and reads both requests",
	{ timeout: 300_000, tags: ["acceptance", "browser-routed-model"] },
	async ({ signal, task }) => {
		assert.ok(chrome, "Set CHROME_PATH for the routed model journey")
		const providerModel = "deepseek/deepseek-v4.1-flash"
		const model = `openrouter/${providerModel}`
		const name = "Reading room assistant"
		const first = "Remember the shelf label Marigold."
		const followup = "Which shelf label did I give you?"
		const saved = "Saved the shelf label."
		const recalled = "The shelf label is Marigold."
		const provider = await startScriptedMessagesServer(({ body }) => ({
			text: body.includes(followup) && body.includes(first) ? recalled : saved,
			usageFrames: {
				start: { input_tokens: 19, output_tokens: 0, cache_read_input_tokens: null },
				delta: {
					input_tokens: 19,
					output_tokens: 7,
					cache_creation_input_tokens: null,
					cost: 0.0000015,
				},
			},
		}))
		const logs: Array<string> = []
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				deepSeekBaseUrl: provider.baseUrl,
				openRouterBaseUrl: provider.baseUrl,
				oauthProviderUrl: provider.baseUrl,
				logs,
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			Object.assign(task.meta, { workerLogs: logs })
			const baseUrl = worker.baseUrl
			const { createResource, waitForSession } = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			await createResource("/v1/environments", { name: "Reading room" })
			const owner = new Checkfu({ baseUrl, apiKey: TEST_API_KEY })
			try {
				const forward: typeof fetch = (input, init) => {
					const request = new Request(input, init)
					const { pathname, search } = new URL(request.url)
					return fetch(new Request(baseUrl + pathname + search, request))
				}
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser, browserVersion) => {
							Object.assign(task.meta, { browserVersion })
							const { evaluate, send } = browser
							const click = (label: string, selector = "button") =>
								until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
								if (control.disabled || control.textContent.trim() !== ${JSON.stringify(label)}) return false;
								control.click();
								return true;
							})`),
									label,
								)
							const fill = async (selector: string, value: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
								const field = document.querySelector(${JSON.stringify(selector)});
								if (!field || field.disabled) return false;
								field.focus();
								field.select();
								return true;
							})()`),
									selector,
								)
								await send("Input.insertText", { text: value })
							}
							const visible = (selector: string, value: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.querySelector(${JSON.stringify(selector)})?.innerText.includes(${JSON.stringify(value)})`,
										),
									value,
								)
							await send("Page.navigate", { url: origin + "/agents/new" })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await fill("#agent-name", name)
							await until(
								() =>
									evaluate<boolean>(`(() => {
							const harness = document.querySelector('#agent-harness');
							if (!harness || ![...harness.options].some(option => option.value === 'deepseek')) return false;
							harness.value = 'deepseek';
							harness.dispatchEvent(new Event('change', { bubbles: true }));
							return true;
						})()`),
								"the DeepSeek harness option",
							)
							await fill("#agent-model", "openrouter/")
							await until(
								() =>
									evaluate<boolean>(
										`[...document.querySelectorAll('#agent-model-suggestions option')].some(option => option.value === ${JSON.stringify(model)})`,
									),
								"the routed model in the catalog",
							)
							await fill("#agent-model", model)
							await click("Create agent")
							await visible("h1", name)
							await click("Start session", "a")
							await fill("textarea", first)
							await click("Start session")
							const sessionId = await until(
								() =>
									evaluate<string | undefined>(
										String.raw`location.pathname.match(/^\/sessions\/(sess_[^/]+)$/u)?.[1]`,
									),
								"the new routed Session",
							)
							const transcript = '[aria-label="Session transcript"]'
							await visible(transcript, saved)
							await waitForSession(
								sessionId,
								(state) => state.status === "idle" && state.turn === 1,
								30_000,
								signal,
							)
							await fill('textarea[aria-label="Message"]', followup)
							await click("Send")
							await visible(transcript, recalled)
							await waitForSession(
								sessionId,
								(state) => state.status === "idle" && state.turn === 2,
								30_000,
								signal,
							)
							const session = await owner.sessions.retrieve(sessionId)
							expect(session.agent).toMatchObject({ version: 1, harness: "deepseek" })
							expect(await owner.agents.retrieve(session.agent.id)).toMatchObject({
								harness: "deepseek",
								model: { id: model },
							})
							expect(provider.calls).toHaveLength(2)
							for (const request of provider.calls) {
								expect(request).toMatchObject({
									path: "/v1/messages",
									model: providerModel,
									authorization: `Bearer ${TEST_OPENROUTER_KEY}`,
								})
								expect(request.apiKey).toBeUndefined()
							}
							const receipt = {
								provider: "openrouter",
								model: providerModel,
								status: "settled",
								usage: { input_tokens: 19, output_tokens: 7 },
								cost: { type: "provider_reported", micro_usd: 2 },
							}
							await expect
								.poll(
									async () =>
										(await owner.sessions.usage.requests.list(sessionId, { order: "asc" })).data,
									{
										timeout: 15_000,
									},
								)
								.toMatchObject([
									{ ...receipt, turn: 1 },
									{ ...receipt, turn: 2 },
								])
							await click("Show requests")
							const usage = '[aria-label="Model usage"]'
							await visible(usage, "2 recorded requests")
							await visible(usage, providerModel)
							await visible(usage, "Known subtotal")
						}),
					TEST_API_KEY,
					baseUrl,
				)
			} finally {
				await owner.close()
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
