import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { AutomationId } from "@checkfu/sdk/Schemas"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"runs a Workflow with JSON input and recovers the same committed run after sign-in",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						apiKey: TEST_API_KEY,
						baseURL: "https://api.test",
						fetch: apiFetch,
					})
					const laterResponse = Promise.withResolvers<void>()
					const firstRunDetails = Promise.withResolvers<void>()
					try {
						const agent = await client.agents.create({
							name: "Order assistant",
							model: "gpt-4o-mini",
						})
						const workspace = await client.environments.create({ name: "Order desk" })
						const automation = await client.automations.create({
							name: "Acknowledge an order",
							agent: agent.id,
							environment_id: workspace.id,
							initial_events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Acknowledge the order." }],
								},
							],
							start: "finish",
							nodes: { finish: { type: "end", result: "Queued {{trigger.body.label}}" } },
						})
						const body = { label: "Handwritten notes", draft: false, quantity: 0 }
						const requests: Array<{ key: string | null; text: string }> = []
						const acknowledgements: Array<string> = []
						const path = `/v1/automations/${automation.id}`
						let requestedRunDetails = false
						const proxy: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (request.method === "GET" && url.pathname === path + "/runs/1") {
								requestedRunDetails = true
								await firstRunDetails.promise
							}
							if (request.method === "POST" && url.pathname === path + "/run") {
								assert.fail("The input form called the endpoint for runs without input")
							}
							if (request.method !== "POST" || url.pathname !== path + "/run_with_input") {
								return apiFetch(request)
							}
							requests.push({
								key: request.headers.get("idempotency-key"),
								text: await request.clone().text(),
							})
							if (requests.length === 2) {
								return new Response(null, { status: 401 })
							}
							const response = await apiFetch(request)
							expect(response.status).toBe(201)
							const receipt = (await response.clone().json()) as { id: string }
							acknowledgements.push(receipt.id)
							if (requests.length === 1) {
								await response.body?.cancel()
								return Response.json(
									{ error: { type: "api_error", message: "The run receipt was lost." } },
									{ status: 503 },
								)
							}
							if (requests.length === 4) {
								await laterResponse.promise
							}
							return response
						}
						const list = () =>
							client.automationRuns.list({ automation_id: AutomationId.make(automation.id) })
						await withDashboard(proxy, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill, text } = connectionControls(browser)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(
											"[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Run with input')",
										),
									"Run with input on the Automation page",
									3000,
								)
								await click("Run with input")
								await until(
									() => evaluate<boolean>("document.activeElement?.id === 'automation-run-json'"),
									"focus on the input editor",
								)
								expect(
									await evaluate<boolean>(`(() => {
									const field = document.activeElement.getBoundingClientRect()
									const submit = document.querySelector('#automation-run-input button[type="submit"]')
										.getBoundingClientRect()
									return field.width >= 280 && field.left >= 0 && field.right <= innerWidth &&
										submit.width > 0 && submit.left >= 0 && submit.right <= innerWidth
								})()`),
								).toBe(true)
								await click("Cancel")
								await until(
									() =>
										evaluate<boolean>(
											"document.activeElement?.textContent.trim() === 'Run with input'",
										),
									"focus back on the input action",
								)
								await click("Run with input")
								await fill("#automation-run-json", '{"label":')
								await click("Start run")
								await text("Enter valid JSON.")
								await fill("#automation-run-json", JSON.stringify({ label: "é".repeat(33_000) }))
								await click("Start run")
								await text("The input must fit in 64 KiB.")
								expect(requests).toEqual([])
								expect((await list()).data).toEqual([])
								await fill("#automation-run-json", JSON.stringify(body, null, 2))
								const documentStart = await evaluate<number>("performance.timeOrigin")
								expect(
									await evaluate<number>(
										'fetch("/auth/sign-out", { method: "POST" }).then(reply => reply.status)',
									),
								).toBe(204)
								await click("Start run")
								await text("Sign in again to submit your run input.")
								expect(requests).toEqual([])
								await fill("#automation-run-sign-in-key", TEST_API_KEY)
								await click("Sign in")
								await until(
									() => evaluate<boolean>("document.activeElement?.id === 'automation-run-json'"),
									"the restored input editor",
								)
								expect(JSON.parse(await evaluate<string>("document.activeElement.value"))).toEqual(
									body,
								)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
								await click("Start run")
								await text("The run receipt was lost.")
								expect(requests).toHaveLength(1)
								const receipt = await until(
									async () => (await list()).data[0],
									"the committed input run",
								)
								expect((await client.automationRuns.delivery(receipt.id)).body).toEqual(body)
								await click("Retry run")
								await text("Your pending run request is still here.")
								expect(requests).toHaveLength(2)
								expect(
									await evaluate<number>(
										'fetch("/auth/sign-out", { method: "POST" }).then(reply => reply.status)',
									),
								).toBe(204)
								await fill("#automation-run-sign-in-key", TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>("document.activeElement?.textContent.trim() === 'Retry run'"),
									"focus restored to Retry run",
								)
								await click("Retry run")
								await until(() => acknowledgements.length === 2, "the retried run receipt")
								await until(() => requestedRunDetails, "the held numbered run read")
								await text("Queued Handwritten notes")
								expect(requests).toHaveLength(3)
								const first = requests[0]
								assert.ok(first)
								expect(first.key).toEqual(expect.any(String))
								expect(
									requests.every(
										(request) => request.key === first.key && request.text === first.text,
									),
								).toBe(true)
								expect(JSON.parse(first.text)).toEqual({ input: body })
								expect(acknowledgements).toEqual([receipt.id, receipt.id])
								expect((await list()).data).toMatchObject([
									{ id: receipt.id, result: "Queued Handwritten notes", session_id: null },
								])
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.getAttribute('aria-label') === 'Latest requested run'`,
										),
									"keyboard focus on the accepted run confirmation",
									5000,
								)
								const tab = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }
								await send("Input.dispatchKeyEvent", { type: "keyDown", ...tab })
								await send("Input.dispatchKeyEvent", { type: "keyUp", ...tab })
								expect(await evaluate<string>("document.activeElement?.getAttribute('href')")).toBe(
									`/automations/${automation.id}/runs/${receipt.run}`,
								)
								expect(
									await evaluate<string>(
										`document.querySelector('[aria-label="Latest requested run"] [role="status"]')?.textContent`,
									),
								).toBe(`Run #${receipt.run} completed.`)
								firstRunDetails.resolve()

								await click("Run with input")
								await fill("#automation-run-json", JSON.stringify({ label: "Printed maps" }))
								await click("Start run")
								await until(
									() => acknowledgements.length === 3,
									"the later accepted run with its response held",
								)
								const agentHref = `/agents/${agent.id}?version=1`
								const pinnedAgent = `document.querySelector(${JSON.stringify(`main a[href="${agentHref}"]`)})`
								await evaluate(`${pinnedAgent}.focus()`)
								expect(await evaluate<string>("document.activeElement?.getAttribute('href')")).toBe(
									agentHref,
								)
								laterResponse.resolve()
								await text("Run #2 completed.")
								await evaluate(
									"new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
								)
								expect(await evaluate<string>("document.activeElement?.getAttribute('href')")).toBe(
									agentHref,
								)
								expect((await list()).data).toMatchObject([
									{ id: acknowledgements[2], result: "Queued Printed maps" },
									{ id: receipt.id, result: "Queued Handwritten notes" },
								])

								await send("Page.navigate", {
									url: `${origin}/automations/${automation.id}/runs/${receipt.run}`,
								})
								await click("Delivery input", "summary")
								const delivery = await until(
									() =>
										evaluate<string | undefined>(
											'document.querySelector(`details[aria-label="Delivery input"] pre`)?.textContent',
										),
									"the input shown on the exact Run page",
								)
								expect(JSON.parse(delivery)).toEqual(body)
							}),
						)
					} finally {
						firstRunDetails.resolve()
						laterResponse.resolve()
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
