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
							await until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll(
									'[aria-label="Session activity and settings"] > dl > dt'
								)].some(term => term.textContent === "Tokens" &&
									term.nextElementSibling?.textContent === "36")`),
								"36 reported tokens in the Session summary",
							)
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

it.skipIf(!required && !chrome)(
	"selects a managed custom harness model and sees its receipt in Chrome",
	{ tags: ["acceptance", "browser-custom-managed-model"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const model = "checkfu/anthropic/claude-sonnet-5-5"
		const name = "Reading list editor"
		const prompt = "Give this reading list a short title."
		const answer = "Summer Reading"
		const provider = await startScriptedMessagesServer(() => ({ text: answer }))
		const harness = await startScriptedCustomHarnessServer(({ input, tools, tool_results }) => {
			const tool = tools.find(({ name }) => name === "checkfu_generate_text")
			const result = tool_results[0]
			if (tool === undefined || result?.is_error) {
				return { version: 1, type: "error" }
			}
			return result === undefined
				? {
						version: 1,
						type: "tool_call",
						id: "title",
						name: tool.name,
						arguments: { prompt: input },
					}
				: { version: 1, type: "reply", text: result.text }
		})
		try {
			const worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
				anthropicBaseUrl: provider.baseUrl,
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
				const { createResource } = piSessionHelpers({
					baseUrl: () => worker.baseUrl,
					agentId: () => "",
					environmentId: () => "",
				})
				const environment = await createResource("/v1/environments", { name: "Reading list" })
				await withDashboard(
					(input, init) => {
						const request = new Request(input, init)
						const { pathname, search } = new URL(request.url)
						return fetch(new Request(worker.baseUrl + pathname + search, request))
					},
					(origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const click = (label: string) =>
								until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
						if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false;
						button.click();
						return true;
					})`),
									label,
								)
							const focus = (selector: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
						const field = document.querySelector(${JSON.stringify(selector)});
						if (!field || field.disabled) return false;
						field.focus();
						field.select();
						return document.activeElement === field;
					})()`),
									selector,
								)
							const contains = (selector: string, text: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.querySelector(${JSON.stringify(selector)})?.innerText.includes(${JSON.stringify(text)})`,
										),
									text,
								)
							await send("Page.navigate", { url: `${origin}/agents/new` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await focus("#agent-name")
							await send("Input.insertText", { text: name })
							await evaluate(`(() => {
						const harness = document.querySelector('#agent-harness');
						harness.value = 'custom';
						harness.dispatchEvent(new Event('change', { bubbles: true }));
					})()`)
							await focus("#agent-model")
							await until(
								() =>
									evaluate<boolean>(
										`[...document.querySelectorAll('#agent-model-suggestions option')].some(option => option.value === ${JSON.stringify(model)})`,
									),
								"the managed model suggestion",
							)
							await send("Input.insertText", { text: model })
							await click("Create agent")
							await contains("h1", name)
							const agent = await evaluate<string>("location.pathname.split('/').at(-1)")
							expect(agent).toMatch(/^agent_/u)
							const session = await createResource("/v1/sessions", {
								agent,
								environment_id: environment.id,
							})
							await send("Page.navigate", { url: `${origin}/sessions/${session.id}` })
							await focus('textarea[aria-label="Message"]')
							await send("Input.insertText", { text: prompt })
							await click("Send")
							await contains('[aria-label="Session transcript"]', answer)
							await click("Show requests")
							const usage = '[aria-label="Model usage"]'
							await contains(usage, "1 recorded request")
							await contains(usage, "claude-sonnet-5-5")
							await contains(usage, "Known subtotal")
							expect(provider.calls.map(({ model }) => model)).toEqual(["claude-sonnet-5-5"])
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
