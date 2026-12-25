import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"reviews a branched Workflow removal and saves only the chosen reconnection",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await client.agents.create({ name: "Request reviewer", model: "fixture" })
						const environment = await client.environments.create({ name: "Review room" })
						const branch = (field: string, then: string) =>
							({
								when: { all: [{ value: `{{trigger.body.${field}}}`, op: "equals", to: true }] },
								then,
							}) as const
						const nodes = {
							route: {
								type: "if",
								cases: [
									branch("review", "approval"),
									branch("hold", "held"),
									branch("report", "prepare"),
								],
								else: "done",
							},
							approval: {
								type: "approve",
								message: "Review this request",
								then: { approved: "done", declined: "held", timed_out: null },
							},
							prepare: {
								type: "code",
								script: "return { total: 2 };",
								then: { out: "report", error: null },
							},
							report: { type: "end", result: "Total {{nodes.prepare.output.total}}" },
							done: { type: "end", result: "Request filed" },
							held: { type: "end", result: "Request held" },
						} as const satisfies Record<string, AutomationNode>
						const automation = await client.automations.create({
							name: "File incoming requests",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "File the request." }] },
							],
							start: "route",
							nodes,
							run_budget_micro_usd: 5_000_000,
						})
						const retrieve = () => client.automations.retrieve(automation.id)
						const pendingRefresh = Promise.withResolvers<void>()
						const allowRefresh = Promise.withResolvers<void>()
						let saved = false
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (new URL(request.url).pathname !== `/v1/automations/${automation.id}`) {
								return apiFetch(request)
							}
							if (saved && request.method === "GET") {
								pendingRefresh.resolve()
								await allowRefresh.promise
							}
							const response = await apiFetch(request)
							if (request.method === "POST" && response.ok) {
								saved = true
							}
							return response
						}
						try {
							await withDashboard(dashboardFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const { click, choose, fill, text } = connectionControls(browser)
									const selectStep = (id: string) =>
										until(
											() =>
												evaluate<boolean>(`(() => {
										const card = document.querySelector('[aria-label="Workflow map"] button[title="' + ${JSON.stringify(id)} + '"]');
										if (!card) return false;
										if (card.getAttribute('aria-pressed') === 'true') return true;
										card.click(); return false;
									})()`),
											`selecting ${id}`,
										)
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: true,
									})
									await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Edit workflow")
									await selectStep("approval")
									await click("Remove approval")
									await until(
										() =>
											evaluate<boolean>(`(() => {
										const heading = document.getElementById('workflow-removal-heading');
										const panel = heading?.closest('section');
										return document.activeElement === heading && panel?.scrollWidth <= panel?.clientWidth + 1 &&
											Array.from(panel.querySelectorAll('button')).some(button => button.disabled && button.textContent.trim() === 'Remove step');
									})()`),
										"a phone-width review requires choosing a destination",
									)
									await choose("workflow-approval-reconnect", "done")
									await click("Keep step")
									await until(
										() =>
											evaluate<boolean>(
												`document.activeElement?.getAttribute('aria-label') === 'Remove approval'`,
											),
										"focus on the removal action after cancel",
									)
									await selectStep("route")
									await click("Remove route")
									await text("nothing leads to this node.")
									await click("Keep step")
									await selectStep("prepare")
									await click("Remove prepare")
									await text('report: "prepare" is not a node.')
									expect(
										await evaluate<boolean>(
											`!Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === 'Remove step' && !button.disabled)`,
										),
									).toBe(true)
									await click("Keep step")
									await selectStep("approval")
									await click("Remove approval")
									await choose("workflow-approval-reconnect", "done")
									await click("Remove step")
									await until(
										() =>
											evaluate<boolean>(`document.querySelector('[aria-label="Workflow map"] button[title="approval"]') === null &&
											document.querySelector('[aria-label="Workflow map"] button[title="done"]')?.getAttribute('aria-pressed') === 'true' &&
											document.activeElement?.matches('[aria-label="Selected workflow node"] h3') === true && document.activeElement.textContent.trim() === 'done'`),
										"removal selects and focuses its destination",
									)
									expect((await retrieve()).revision).toBe(automation.revision)
									await click("Save workflow")
									await expect
										.poll(async () => (await retrieve()).revision)
										.toBe(automation.revision + 1)
									await pendingRefresh.promise
									await click("Edit workflow")
									await until(
										() =>
											evaluate<boolean>(`document.getElementById('workflow-done-result')?.value === 'Request filed' &&
										document.querySelector('[aria-label="Workflow map"] button[title="approval"]') === null`),
										"the reopened editor shows the saved destination and omits the removed step",
									)
									await fill("#workflow-done-result", "Request recorded")
									await click("Save workflow")
									await expect
										.poll(async () => (await retrieve()).revision)
										.toBe(automation.revision + 2)
								}),
							)
						} finally {
							allowRefresh.resolve()
						}
						const { approval: _removed, ...remaining } = nodes
						const edited = await retrieve()
						expect(edited.run_budget_micro_usd).toBe(5_000_000)
						expect(edited.nodes).toEqual({
							...remaining,
							done: { type: "end", result: "Request recorded" },
							route: {
								...nodes.route,
								cases: [{ ...nodes.route.cases[0], then: "done" }, ...nodes.route.cases.slice(1)],
							},
						})
						for (const [input, result, node, exit] of [
							[{ review: true }, "Request recorded", "done", "case_1"],
							[{ hold: true }, "Request held", "held", "case_2"],
						] as const) {
							const { id } = await client.automations.runWithInput(automation.id, { input })
							await expect
								.poll(() => client.automationRuns.retrieve(id), { timeout: 12_000 })
								.toMatchObject({
									status: "succeeded",
									result,
									steps: [
										{ node: "route", exit },
										{ node, type: "end" },
									],
								})
						}
						await expect(client.sessions.list()).resolves.toMatchObject({ data: [] })
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
