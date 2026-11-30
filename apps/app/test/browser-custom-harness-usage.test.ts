import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { piSessionHelpers } from "../../api/test/workerd/PiSessionStack.ts"
import { startScriptedCustomHarnessServer } from "../../api/test/workerd/ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "../../api/test/workerd/ScriptedMessagesServer.ts"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"distinguishes reported Session tokens from provider receipts for a custom harness in Chrome",
	{ tags: ["acceptance", "browser-custom-harness-usage"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const task = "Check the reading list."
		const answer = "Two titles are ready."
		const providerKey = "outside-provider-fixture"
		const modelId = "reading-list-v1"
		const provider = await startScriptedMessagesServer(() => ({
			text: answer,
			usageFrames: { start: { input_tokens: 12 }, delta: { output_tokens: 6 } },
		}))
		const harness = await startScriptedCustomHarnessServer(({ input, model }) => ({
			frames: (async function* () {
				for (const request of [input, `Verify: ${input}`]) {
					const response = await fetch(`${provider.baseUrl}/v1/messages`, {
						method: "POST",
						headers: { "x-api-key": providerKey, "content-type": "application/json" },
						body: JSON.stringify({
							model,
							messages: [{ role: "user", content: request }],
							stream: true,
						}),
						signal,
					})
					assert.ok(response.ok && (await response.text()).includes(answer))
				}
				yield {
					version: 1,
					type: "reply",
					text: answer,
					usage: { input_tokens: 24, output_tokens: 12 },
				} as const
			})(),
		}))
		try {
			const worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				customHarness: harness.registration,
				oauthProviderUrl: `${provider.baseUrl}/v1/messages`,
				signal,
				fixture: {
					config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: "ProviderCredentialsFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			try {
				const { createResource, waitForSession } = piSessionHelpers({
					baseUrl: () => worker.baseUrl,
					agentId: () => "",
					environmentId: () => "",
				})
				const agent = await createResource("/v1/agents", {
					name: "Reading list helper",
					harness: "custom",
					model: modelId,
				})
				const environment = await createResource("/v1/environments", { name: "Reading list" })
				const session = await createResource("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				const client = new Checkfu({ baseUrl: worker.baseUrl, apiKey: TEST_API_KEY })
				const forward: typeof fetch = (input, init) => {
					const request = new Request(input, init)
					const { pathname, search } = new URL(request.url)
					return fetch(new Request(worker.baseUrl + pathname + search, request))
				}
				await withDashboard(
					forward,
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const click = (label: string) =>
								until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
										if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false;
										button.click();
										return true;
									})`),
									label,
								)
							const contains = (selector: string, text: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.querySelector(${JSON.stringify(selector)})?.innerText.includes(${JSON.stringify(text)})`,
										),
									text,
								)
							await send("Page.navigate", { url: `${origin}/sessions/${session.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const field = document.querySelector('textarea[aria-label="Message"]');
									if (!field || field.disabled) return false;
									field.focus();
									return document.activeElement === field;
								})()`),
								"the Session composer",
							)
							await send("Input.insertText", { text: task })
							await click("Send")
							await contains('[aria-label="Session transcript"]', answer)
							await waitForSession(
								session.id,
								(state) => state.status === "idle" && state.turn === 1,
							)
							expect(harness.calls.map(({ input }) => input)).toEqual([task])
							expect(
								provider.calls.map(({ body, apiKey }) => ({
									payload: JSON.parse(body) as unknown,
									apiKey,
								})),
							).toEqual(
								[task, `Verify: ${task}`].map((content) => ({
									payload: { model: modelId, messages: [{ role: "user", content }], stream: true },
									apiKey: providerKey,
								})),
							)
							expect((await client.sessions.retrieve(session.id)).usage).toMatchObject({
								input_tokens: 24,
								output_tokens: 12,
							})
							expect(await client.sessions.usage.retrieve(session.id)).toMatchObject({
								requests_started: 0,
								requests_settled: 0,
								known_cost_micro_usd: null,
								recorded_usage: { input_tokens: 0, output_tokens: 0 },
							})
							expect(await client.sessions.usage.requests.list(session.id)).toMatchObject({
								data: [],
								next_page: null,
							})
							await contains("main", "36 tokens")
							await click("Show requests")
							const usage = '[aria-label="Model usage"]'
							await contains(usage, "Cost unavailable")
							await contains(usage, "No recorded requests.")
							await contains(usage, "Provider requests made outside Checkfu are excluded.")
						}),
					TEST_API_KEY,
				)
			} finally {
				await worker.stop()
			}
		} finally {
			await Promise.all([harness.close(), provider.close()])
		}
	},
)
