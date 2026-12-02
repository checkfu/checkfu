import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { it } from "vitest"
import {
	alternateRuntime,
	incompatibleRuntime,
	originalRuntime,
	remainingRuntimes,
	runtimeSelectionJourney,
	runtimeTask,
} from "../../api/test/helpers/RuntimeSelectionJourney.ts"
import { makeRuntimeSelectionTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { harnessLabel } from "../src/harness-labels.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import type { openDevtools } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const PAGE_STATE = `JSON.stringify({
	href: location.href,
	main: document.querySelector("main")?.innerText.slice(0, 1000) ?? null,
})`

const isRequest = (
	value: unknown,
): value is { readonly requestId: string; readonly request: { readonly url: string } } =>
	typeof value === "object" &&
	value !== null &&
	"requestId" in value &&
	typeof value.requestId === "string" &&
	"request" in value &&
	typeof value.request === "object" &&
	value.request !== null &&
	"url" in value.request &&
	typeof value.request.url === "string"

const requestIdOf = (value: unknown) =>
	typeof value === "object" &&
	value !== null &&
	"requestId" in value &&
	typeof value.requestId === "string"
		? value.requestId
		: undefined

// Names the page and its unanswered requests when a step times out, so a failure on CI says
// where the dashboard stopped instead of only which text never appeared.
const watchRequests = async (
	browser: Pick<Awaited<ReturnType<typeof openDevtools>>, "onEvent" | "send">,
) => {
	const started = performance.now()
	const inFlight = new Map<string, { readonly url: string; readonly at: number }>()
	browser.onEvent("Network.requestWillBeSent", (params) => {
		if (isRequest(params)) {
			inFlight.set(params.requestId, {
				url: params.request.url,
				at: Math.round(performance.now() - started),
			})
		}
	})
	for (const settled of ["Network.loadingFinished", "Network.loadingFailed"]) {
		browser.onEvent(settled, (params) => {
			const id = requestIdOf(params)
			if (id !== undefined) {
				inFlight.delete(id)
			}
		})
	}
	await browser.send("Network.enable")
	return () =>
		[...inFlight.values()].map(({ url, at }) => `${new URL(url).pathname} since ${at} ms`)
}

it.skipIf(!required && !chrome)(
	"changes a Session runtime in Chrome and keeps its original message and file",
	{ timeout: 60_000, tags: ["acceptance", "session-runtime-selection-ui"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the Session runtime journey.")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeRuntimeSelectionTestServer
				yield* Effect.promise(async () => {
					const connection = {
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					}
					const owner = new Checkfu(connection)
					try {
						const journey = await runtimeSelectionJourney(owner, connection)
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const unanswered = await watchRequests(browser)
								try {
									const detail = "section[aria-label='Session details']"
									const click = (label: string, selector = "button") =>
										until(
											() =>
												evaluate<boolean>(`
							[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
								if (control.disabled || control.getClientRects().length === 0 ||
									control.textContent.trim() !== ${JSON.stringify(label)}) return false
								control.click()
								return true
							})
						`),
											label,
										)
									const contains = (text: string) =>
										until(
											() =>
												evaluate<boolean>(`
							document.querySelector("main")?.innerText.includes(${JSON.stringify(text)})
						`),
											text,
										)
									const currentRuntime = ({ harness, model }: { harness: string; model: string }) =>
										until(
											() =>
												evaluate<boolean>(`(() => {
						const terms = [...document.querySelectorAll(${JSON.stringify(detail + " dt")})]
						const value = (label) => terms.find(term => term.textContent.trim() === label)
							?.nextElementSibling?.textContent.trim()
						return value("Harness") === ${JSON.stringify(harnessLabel(harness))} &&
							value("Model") === ${JSON.stringify(model)}
					})()`),
											`the saved ${harnessLabel(harness)} runtime with model ${model}`,
										)
									const select = async ({ harness, model }: { harness: string; model: string }) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
								const section = document.querySelector(${JSON.stringify(detail)})
								const form = section?.querySelector("details:has(select)")
								if (!form) return false
								if (!form.open) form.querySelector("summary").click()
								const control = form.querySelector("select")
								if (!form.open || !control || control.matches(":disabled")) return false
								control.value = ${JSON.stringify(harness)}
								control.dispatchEvent(new Event("change", { bubbles: true }))
								return true
							})()`),
											"the enabled harness selector",
										)
										await until(
											() =>
												evaluate<boolean>(`(() => {
								const field = document.querySelector(${JSON.stringify(detail + " form input[required]")})
								if (!field || field.matches(":disabled")) return false
								field.focus()
								field.select()
								return document.activeElement === field
							})()`),
											"the model field",
										)
										await send("Input.insertText", { text: model })
										await click("Use for future turns", detail + " button")
									}
									const destination = `${origin}/sessions/${journey.id}`
									await send("Page.navigate", { url: destination })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await contains(runtimeTask)
									await contains("Model gpt-4o-mini")
									const sourceSession = await owner.sessions.retrieve(journey.id)
									const pinnedAgent = sourceSession.agent
									const review = "The source session uses"
									await click("Schedule this session", "a")
									await contains(`Runs use agent v${pinnedAgent.version}.`)
									assert.equal(
										await evaluate<boolean>(
											`document.querySelector("main")?.innerText.includes(${JSON.stringify(review)})`,
										),
										false,
									)
									await send("Page.navigate", { url: destination })
									await contains(runtimeTask)
									await click("Session details")
									await currentRuntime(originalRuntime)
									await select(incompatibleRuntime)
									await contains('does not support model "gpt-4o-mini"')
									await currentRuntime(originalRuntime)
									await select(alternateRuntime)
									await currentRuntime(alternateRuntime)
									await contains("Model deepseek-flash")
									await journey.persisted(alternateRuntime, 1)
									await click("Schedule this session", "a")
									await contains(`${review} DeepSeek with ${alternateRuntime.model}.`)
									await contains(
										`Scheduled runs use agent v${pinnedAgent.version} with Pi and ${originalRuntime.model}.`,
									)
									await click("Create automation")
									const scheduled = await until(
										async () => (await owner.automations.list()).data[0],
										"the automation saved from the selected Session",
									)
									assert.deepEqual(scheduled.agent, {
										id: pinnedAgent.id,
										version: pinnedAgent.version,
									})
									await journey.persisted(alternateRuntime, 1)
									await send("Page.navigate", { url: destination })
									await contains(runtimeTask)
									await click("Session details")
									for (const [index, runtime] of remainingRuntimes.entries()) {
										await select(runtime)
										await currentRuntime(runtime)
										await journey.persisted(runtime, index + 2)
									}
									await contains(runtimeTask)
									await click("Resources (1)", "summary")
									await contains("/mnt/session/uploads/reading.txt")
								} catch (error) {
									const page = await evaluate<string>(PAGE_STATE).catch(String)
									throw new Error(
										`${error instanceof Error ? error.message : String(error)}\nPage: ${page}\nUnanswered requests: ${JSON.stringify(unanswered())}`,
										{ cause: error },
									)
								}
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
