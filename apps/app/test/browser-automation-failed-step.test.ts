import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import { Checkfu } from "@checkfu/sdk"
import { Effect, Redacted } from "effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	makeTestServer,
	TEST_API_KEY,
	WorkflowHttpInTest,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"opens the terminal failed step from the run summary",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const assets = new URL("../dist/assets/", import.meta.url)
		const scripts = (await readdir(assets)).filter((file) => file.endsWith(".js"))
		const traceChunks = (
			await Promise.all(
				scripts.map(async (file) => ({
					file,
					containsTrace: (await readFile(new URL(file, assets), "utf8")).includes(
						'name:"AutomationRunPathDetails"',
					),
				})),
			)
		).filter(({ containsTrace }) => containsTrace)
		assert.equal(traceChunks.length, 1, "The production build must contain one lazy run trace.")
		const traceScript = traceChunks[0]?.file
		assert.ok(traceScript)
		const url = "https://orders.example.com/review"
		const problem = "Could not register the order."
		const requests: Array<string> = []
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
						Effect.provideService(WorkflowHttpInTest, {
							send: ({ request }) =>
								Effect.suspend(() => {
									requests.push(request.method)
									return Effect.fail({
										_tag: "WorkflowHttpRefused" as const,
										error_type: "workflow_http_error",
										message: request.method === "POST" ? problem : "Primary check unavailable.",
										unrecoverable: false as const,
									})
								}),
						}),
					)
					yield* Effect.promise(async () => {
						const client = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const agent = await client.agents.create({ name: "Order reviewer", model: "fixture" })
							const environment = await client.environments.create({ name: "Order desk" })
							const vault = await client.vaults.create({ display_name: "Order accounts" })
							const credential = await client.vaults.credentials.create(vault.id, {
								display_name: "Order registry",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [url] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: Redacted.make("order-fixture-key"),
								},
							})
							const action = {
								type: "http",
								url,
								credential: { vault_id: vault.id, credential_id: credential.id },
							} as const
							const automation = await client.automations.create({
								name: "Register an order",
								agent: agent.id,
								environment_id: environment.id,
								initial_events: [
									{
										type: "user.message",
										content: [{ type: "text", text: "Register the order." }],
									},
								],
								start: "primary",
								nodes: {
									primary: { ...action, method: "GET", then: { out: "done", error: "fallback" } },
									fallback: { ...action, method: "POST", then: { out: "done", error: null } },
									done: { type: "end" },
								},
							})
							const queued = await client.automations.runWithInput(automation.id, { input: {} })
							const failed = await until(async () => {
								const run = await client.automationRuns.retrieve(queued.id)
								return run.status === "failed" ? run : undefined
							}, "the independently recorded run failure")
							expect(failed.steps).toMatchObject([
								{
									node: "primary",
									exit: "error",
									error: { message: "Primary check unavailable." },
								},
								{ node: "fallback", exit: "error", error: { message: problem } },
							])
							expect(requests).toEqual(["GET", "POST"])
							const path = `/automations/${automation.id}/runs/${queued.run}?runs=failed`
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate, onEvent } = browser
									const { click, text } = connectionControls(browser)
									let delayedTrace: string | undefined
									onEvent("Fetch.requestPaused", (event) => {
										if (
											typeof event === "object" &&
											event !== null &&
											"requestId" in event &&
											typeof event.requestId === "string"
										) {
											delayedTrace = event.requestId
										}
									})
									await send("Fetch.enable", {
										patterns: [
											{ urlPattern: `${origin}/assets/${traceScript}`, requestStage: "Request" },
										],
									})
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 640,
										deviceScaleFactor: 1,
										mobile: false,
									})
									await send("Page.navigate", { url: origin + path })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await text(problem)
									const traceRequest = await until(() => delayedTrace, "the held lazy run trace")
									const openFailedStep = async () => {
										await until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll("main a")].some(link => {
												if (link.textContent !== "Show failed step") return false;
												link.focus();
												return document.activeElement === link;
											})`),
											"keyboard focus on the failed-step link",
										)
										const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
										await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
										await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
									}
									try {
										await openFailedStep()
										await until(
											() =>
												evaluate<boolean>(
													`location.hash === "#run-step-2" && document.getElementById("run-step-2") === null`,
												),
											"navigation to the failed step before its trace has loaded",
										)
									} finally {
										await send("Fetch.continueRequest", { requestId: traceRequest })
									}
									const focusedFailedStep = () =>
										until(
											() =>
												evaluate<boolean>(`(() => {
											const step = document.activeElement;
											return step?.matches('li') === true &&
												step.querySelector('strong')?.textContent === 'fallback' &&
												step.textContent.includes(${JSON.stringify(problem)}) &&
												step.getBoundingClientRect().top < innerHeight &&
												step.getBoundingClientRect().bottom > 0;
										})()`),
											"focus on the terminal failed step",
										)
									await focusedFailedStep()
									expect(await evaluate<string>("location.pathname + location.search")).toBe(path)
									await evaluate("history.back()")
									await until(
										() => evaluate<boolean>('location.hash === ""'),
										"the original run URL",
									)
									await openFailedStep()
									await focusedFailedStep()
								}),
							)
							expect(requests).toEqual(["GET", "POST"])
						} finally {
							await client.close()
						}
					})
				}),
			),
		)
	},
)
