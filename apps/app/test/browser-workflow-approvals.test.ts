import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	JudgmentNetworkInTest,
	makeTestServer,
	TEST_API_KEY,
	WorkflowHttpInTest,
} from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it
	.skipIf(!required && !chrome)
	.each(["received", "lost", "conflicting", "guarded", "detail"] as const)(
	"approves one run on a narrow screen with its reply %s",
	{ timeout: 90_000, tags: ["acceptance"] },
	async (reply) => {
		assert.ok(chrome, "Set CHROME_PATH to verify workflow approvals in Chrome")
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const guarded = reply === "guarded"
					const detail = reply === "detail"
					const release = Promise.withResolvers<void>()
					const entered = Promise.withResolvers<void>()
					let dispatched = 0
					const judged: Array<string> = []
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(
							WorkflowHttpInTest,
							guarded
								? {
										send: () =>
											Effect.gen(function* () {
												dispatched += 1
												entered.resolve()
												yield* Effect.promise(() => release.promise)
												return { output: { status: 200, body: true } }
											}),
									}
								: null,
						),
						Effect.provideService(
							JudgmentNetworkInTest,
							guarded
								? async (input, init) => {
										const body = await new Request(input, init).text()
										judged.push(body)
										return Response.json({
											answers: {
												answer: {
													type: "choice",
													probabilities: body.includes("Restricted item")
														? { run: 0.01, review: 0.01, refuse: 0.98 }
														: { run: 0.41, review: 0.38, refuse: 0.21 },
												},
											},
											usage: { input_tokens: 27 },
										})
									}
								: null,
						),
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const sdk = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const agent = await sdk.agents.create(
								{ name: "Catalog reviewer", model: "fixture" },
								{ idempotencyKey: "catalog-reviewer" },
							)
							const env = await sdk.environments.create(
								{ name: "Catalog workspace" },
								{ idempotencyKey: "catalog-workspace" },
							)
							const approval = {
								type: "approve" as const,
								message: "Approve the catalog entry",
								timeout: 300,
								then: { approved: "publish", declined: null, timed_out: null },
							}
							const automation = await sdk.automations.create(
								{
									name: "Catalog review",
									agent: agent.id,
									environment_id: env.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Review the item." }],
										},
									],
									start: "review",
									nodes: {
										review: guarded
											? {
													type: "http",
													method: "GET",
													url: "https://example.com/catalog",
													then: { out: "publish", error: "rejected" },
												}
											: approval,
										publish: { type: "end", result: "Approved: {{trigger.body.title}}" },
										...(guarded ? { rejected: { type: "end" as const, result: "Not sent" } } : {}),
									},
								},
								{ idempotencyKey: "catalog-approval" },
							)
							if (guarded) {
								await withDashboard(apiFetch, (origin) =>
									withChrome(chrome, async (browser) => {
										const { send, evaluate } = browser
										const { click, choose, fill, text } = connectionControls(browser)
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 850,
											deviceScaleFactor: 1,
											mobile: true,
										})
										await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										await click("Edit workflow")
										const openGuardError = async (
											field: "question" | "confidence",
											draft: string,
										) => {
											await until(
												() =>
													evaluate<boolean>(`(() => {
													const step = document.querySelector('[aria-label="Workflow map"] button[title="publish"]');
													if (!step) return false;
													step.click();
													return true;
												})()`),
												"opening a different step",
											)
											await until(
												() =>
													evaluate<boolean>(`(() => {
													const error = [...document.querySelectorAll('[role="alert"]')].find(alert =>
														alert.textContent.includes('Complete the decision guard before saving or testing.'));
													const button = error?.querySelector('button');
													if (!button) return false;
													button.focus();
													return document.activeElement === button;
												})()`),
												"keyboard focus on the decision guard error action",
											)
											const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
											await send("Input.dispatchKeyEvent", {
												type: "keyDown",
												...enter,
												text: "\r",
											})
											await send("Input.dispatchKeyEvent", { type: "keyUp", ...enter })
											await until(
												() =>
													evaluate<boolean>(`document.activeElement?.id === 'workflow-review-guard-${field}' &&
													document.activeElement.getAttribute('aria-invalid') === 'true' &&
													document.activeElement.value === ${JSON.stringify(draft)}`),
												`the invalid decision guard ${field} receives focus with its draft intact`,
												4000,
											)
										}
										await click("Add decision guard")
										await text("Enter a decision question before saving.")
										expect(
											await evaluate<boolean>(`(() => {
											const section = document.querySelector('[aria-label="Decision guard"]');
											return section.scrollWidth <= section.clientWidth + 1 && section.getBoundingClientRect().right <= innerWidth;
										})()`),
										).toBe(true)
										await openGuardError("question", "")
										await fill("#workflow-review-guard-question", "May this catalog entry be sent?")
										await fill("#workflow-review-guard-confidence", "110")
										await text("Enter a percentage above 0 and up to 100.")
										await until(
											() =>
												evaluate<boolean>(
													`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Save workflow' && button.disabled)`,
												),
											"blocking an invalid guard",
										)
										await openGuardError("confidence", "110")
										expect((await sdk.automations.retrieve(automation.id)).revision).toBe(
											automation.revision,
										)
										await fill("#workflow-review-guard-confidence", "80")
										await choose("workflow-review-refused", "rejected")
										await fill("#workflow-sample", '{"title":"Sample catalog entry"}')
										await click("Test workflow")
										await text("Would send HTTP request")
										expect(judged).toHaveLength(1)
										expect(judged[0]).toContain("May this catalog entry be sent?")
										expect(dispatched).toBe(0)
										await click("Save workflow")
										await expect
											.poll(() => sdk.automations.retrieve(automation.id))
											.toMatchObject({
												revision: automation.revision + 1,
												nodes: {
													review: {
														guard: { ask: "May this catalog entry be sent?", sure_at: 0.8 },
														then: { refused: "rejected" },
													},
												},
											})
									}),
								)
								const refused = await sdk.automations.runWithInput(automation.id, {
									input: { title: "Restricted item" },
								})
								await expect
									.poll(() => sdk.automationRuns.retrieve(refused.id))
									.toMatchObject({
										status: "succeeded",
										result: "Not sent",
										steps: [{ node: "review", exit: "refused" }, { node: "rejected" }],
									})
								expect(judged).toHaveLength(2)
								expect(dispatched).toBe(0)
							}
							const otherName = reply === "conflicting" ? automation.name : "Catalog intake"
							const otherAutomation = await sdk.automations.create({
								name: otherName,
								agent: agent.id,
								environment_id: env.id,
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: "Review the item." }] },
								],
								start: "review",
								nodes: { review: approval, publish: { type: "end", result: "Intake completed" } },
							})
							const other = await sdk.automations.runWithInput(otherAutomation.id, {
								input: { title: "Field Notes" },
							})
							const target = await sdk.automations.runWithInput(automation.id, {
								input: { title: "River Maps" },
							})
							await sdk.automations.update(otherAutomation.id, {
								revision: otherAutomation.revision,
								name: "Catalog intake renamed",
							})
							if (!guarded) {
								expect(other.run).toBe(target.run)
							}
							const waiting = await until(async () => {
								const { data } = await sdk.automationRuns.list({ wait_kind: "approval" })
								const row = data.find(({ id }) => id === target.id)
								return row !== undefined && data.some(({ id }) => id === other.id) ? row : undefined
							}, "two separate workflow approvals")
							assert.ok(waiting.wait?.node === "review")
							const { visit } = waiting.wait
							const path = `/automations/${automation.id}/runs/${target.run}`
							const otherPath = `/automations/${otherAutomation.id}/runs/${other.run}`
							const inbox = "/automations/approvals"
							const runResource = `/v1/automation_runs/${target.id}`
							const answers: Array<{ path: string; body: unknown }> = []
							const automationReads: Array<string> = []
							const recoveryReads: Array<string> = []
							let lostReply = false
							const forward: typeof fetch = async (input, init) => {
								const request = new Request(input, init)
								const { pathname } = new URL(request.url)
								if (request.method === "GET" && /^\/v1\/automations\/[^/]+$/u.test(pathname)) {
									automationReads.push(pathname)
								}
								if (request.method === "POST" && pathname === `${runResource}/approval`) {
									answers.push({ path: pathname, body: await request.clone().json() })
									const outcome = reply === "conflicting" ? "declined" : "approved"
									if (reply === "conflicting") {
										await sdk.automationRuns.resolveApproval(target.id, {
											node: "review",
											resolution: outcome,
										})
									} else {
										const response = await apiFetch(request)
										if (reply === "received" || lostReply || !response.ok) {
											return response
										}
									}
									if (guarded) {
										await entered.promise
										expect(await sdk.automationRuns.retrieve(target.id)).toMatchObject({
											status: "running",
											steps: [],
										})
									} else {
										await until(async () => {
											const run = await sdk.automationRuns.retrieve(target.id)
											return run.steps.some(
												({ node, exit }) => node === "review" && exit === outcome,
											)
										}, `the committed ${outcome} outcome before losing the response`)
									}
									lostReply = true
									return Response.json(
										{ error: { message: "The approval response was lost." } },
										{ status: 503 },
									)
								}
								if (lostReply && request.method === "GET" && pathname === runResource) {
									recoveryReads.push(pathname)
								}
								return apiFetch(request)
							}
							await withDashboard(
								forward,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { send, evaluate } = browser
										const key = async (key: "Tab" | "Enter") => {
											const input = {
												key,
												code: key,
												windowsVirtualKeyCode: key === "Tab" ? 9 : 13,
											}
											await send("Input.dispatchKeyEvent", {
												type: "keyDown",
												...input,
												...(key === "Enter" ? { text: "\r" } : {}),
											})
											await send("Input.dispatchKeyEvent", { type: "keyUp", ...input })
										}
										const tabTo = async (expression: string) => {
											for (let index = 0; index < 35; index += 1) {
												if (await evaluate<boolean>(expression)) {
													return
												}
												await key("Tab")
											}
											throw new Error(`No keyboard focus target matched ${expression}.`)
										}
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 850,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await send("Page.navigate", { url: origin + inbox })
										await enterDashboardKey(browser, TEST_API_KEY)
										await key("Enter")
										const twoRows = `document.querySelectorAll('main tbody tr').length === 2`
										await until(
											() => evaluate<boolean>(twoRows),
											"both waiting approvals in the inbox",
										)
										const targetLink = `main tbody a[href=${JSON.stringify(path)}]`
										const otherLink = `main tbody a[href=${JSON.stringify(otherPath)}]`
										const [targetLabel, otherLabel] = await until(
											() =>
												evaluate<[string, string] | undefined>(`(() => {
														const [target, other] = [${JSON.stringify(targetLink)}, ${JSON.stringify(otherLink)}]
													.map(selector => document.querySelector(selector)?.textContent.trim());
														if (target?.startsWith(${JSON.stringify(automation.name)}) &&
															other?.startsWith(${JSON.stringify(otherName)}) && target !== other) return [target, other];
											})()`),
											"the inbox identifies both workflows even when their run numbers match",
										)
										expect(targetLabel).toContain(`Run #${target.run}`)
										expect(otherLabel).toContain(`Run #${other.run}`)
										expect(automationReads).toEqual([])
										const publicRuns = await sdk.automationRuns.list({ wait_kind: "approval" })
										expect(publicRuns.data.find(({ id }) => id === target.id)).toMatchObject({
											automation_name: automation.name,
										})
										expect(publicRuns.data.find(({ id }) => id === other.id)).toMatchObject({
											automation_name: otherName,
										})
										expect(await sdk.automationRuns.retrieve(other.id)).toMatchObject({
											automation_name: otherName,
										})
										const scoped = await sdk.automations.runs.list(otherAutomation.id, {
											status: "waiting",
										})
										expect(scoped.data).toMatchObject([
											{ id: other.id, automation_name: otherName },
										])
										await tabTo(`document.activeElement.matches(${JSON.stringify(targetLink)})`)
										await key("Enter")
										await until(
											() => evaluate<boolean>(`location.pathname === ${JSON.stringify(path)}`),
											"the exact pending run from the inbox",
											5000,
										)
										expect(answers).toEqual([])
										const documentStart = await evaluate<number>("performance.timeOrigin")
										const panel = '[aria-label="Workflow approval"]'
										if (detail) {
											await until(
												() =>
													evaluate<boolean>(
														`document.querySelector(${JSON.stringify(panel)})?.innerText.includes('Approve the catalog entry')`,
													),
												"the pending decision and its request on the Run page",
											)
											await tabTo(
												`document.activeElement.closest(${JSON.stringify(panel)}) !== null && document.activeElement.textContent.trim() === 'Approve'`,
											)
										} else {
											await evaluate("history.back()")
											await until(
												() => evaluate<boolean>(twoRows),
												"the previous inbox after going back",
											)
											await tabTo(`document.activeElement.getAttribute('aria-label') === ${JSON.stringify(`Approve ${targetLabel}`)} &&
											document.activeElement.closest('tr')?.querySelector('a')?.getAttribute('href') === ${JSON.stringify(path)}`)
										}
										await key("Enter")
										const notice = '[aria-label="Approval recorded"]'
										const expectedAnswers = [
											{
												path: `${runResource}/approval`,
												body: {
													node: "review",
													resolution: "approved",
													...(visit === undefined ? {} : { visit }),
												},
											},
										]
										if (reply === "conflicting") {
											await until(
												() =>
													evaluate<boolean>(
														`document.querySelector('main [role="alert"]')?.textContent.includes('The approval response was lost.')`,
													),
												"the reported failure for a conflicting outcome",
												6000,
											)
											expect(answers).toEqual(expectedAnswers)
											expect(recoveryReads).toEqual([runResource])
											expect(
												await evaluate(
													`document.querySelector(${JSON.stringify(`${notice} a`)}) === null`,
												),
											).toBe(true)
											expect(await sdk.automationRuns.retrieve(target.id)).toMatchObject({
												steps: [{ node: "review", exit: "declined" }],
											})
											return
										}
										await until(
											() =>
												evaluate<boolean>(
													detail
														? `(() => {
													const receipt = document.querySelector(${JSON.stringify(`${panel} [role="status"]`)});
													return receipt?.textContent.trim() === 'Approval recorded.' && document.activeElement === receipt &&
														location.pathname === ${JSON.stringify(path)} && performance.timeOrigin === ${documentStart} &&
														!document.querySelector(${JSON.stringify(`${panel} button`)}) && document.scrollingElement.scrollWidth <= innerWidth;
												})()`
														: `(() => {
							const notice = document.querySelector(${JSON.stringify(notice)});
							const link = notice?.querySelector('a');
											return notice?.textContent.includes('Approved') && link?.getAttribute('href') === ${JSON.stringify(path)} &&
														link.textContent.trim() === ${JSON.stringify(`View ${targetLabel}`)} &&
								document.activeElement === link && document.scrollingElement.scrollWidth <= innerWidth;
						})()`,
												),
											"the accessible approval confirmation and exact focused run link",
											6000,
										)
										expect(answers).toEqual(
											guarded ? [...expectedAnswers, ...expectedAnswers] : expectedAnswers,
										)
										expect(recoveryReads).toEqual(reply === "received" ? [] : [runResource])
										if (guarded) {
											expect(await sdk.automationRuns.retrieve(target.id)).toMatchObject({
												status: "running",
												steps: [],
											})
											expect(dispatched).toBe(1)
											release.resolve()
										}
										const approved = await until(async () => {
											const run = await sdk.automationRuns.retrieve(target.id)
											return run.status === "succeeded" ? run : undefined
										}, "the independently saved approved run")
										expect(approved).toMatchObject({
											automation_name: automation.name,
											result: "Approved: River Maps",
										})
										if (guarded) {
											expect(approved.steps[0]).toMatchObject({
												node: "review",
												guard: { approval: "approved" },
											})
											expect(dispatched).toBe(1)
										}
										expect(await sdk.automationRuns.retrieve(other.id)).toMatchObject({
											status: "waiting",
											wait: { node: "review" },
										})
										if (!detail) {
											await until(
												() =>
													evaluate<boolean>(`(() => {
												const links = [...document.querySelectorAll('main tbody a')];
														return links.length === 1 && links[0].matches(${JSON.stringify(otherLink)}) &&
													document.activeElement === document.querySelector(${JSON.stringify(`${notice} a`)});
											})()`),
												"only the other approval remains and the receipt keeps focus",
											)
											await key("Enter")
										}
										await until(
											() =>
												evaluate<boolean>(`(() => {
							const details = document.querySelector('[aria-label="Run details"]');
							const workflow = document.querySelector('[aria-label="Workflow path"]');
							return location.pathname === ${JSON.stringify(path)} &&
								details?.textContent.includes('Approved: River Maps') && workflow?.textContent.includes('review') &&
								workflow?.textContent.includes('publish');
						})()`),
											"the exact result and workflow path after approval",
										)
										if (detail) {
											await evaluate("history.back()")
											await until(
												() =>
													evaluate<boolean>(`location.pathname === ${JSON.stringify(inbox)} &&
													document.querySelectorAll('main tbody a').length === 1 && !!document.querySelector(${JSON.stringify(otherLink)})`),
												"the inbox removes only the answered run after back navigation",
											)
										}
									}),
								TEST_API_KEY,
							)
						} finally {
							release.resolve()
							await sdk.close()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"answers each inline path independently from the approvals inbox",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const client = new Checkfu({
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							dangerouslyAllowBrowser: true,
							fetch: apiFetch,
						})
						try {
							const approval = (message: string, approved: string) => ({
								type: "approve" as const,
								message,
								timeout: 300,
								then: { approved, declined: null, timed_out: null },
							})
							const workflow = await client.automations.create({
								name: "Purchase review",
								start: "checks",
								nodes: {
									checks: {
										type: "parallel",
										branches: {
											inventory: { type: "inline", start: "inventory" },
											shipping: { type: "inline", start: "shipping" },
										},
										then: { out: "done", error: null },
									},
									inventory: approval("Review inventory order", "inventory_done"),
									shipping: approval("Review shipping quote", "shipping_quotes"),
									inventory_done: { type: "end", result: "Inventory" },
									shipping_quotes: {
										type: "parallel",
										branches: {
											domestic: { type: "inline", start: "shipping_domestic" },
											international: { type: "inline", start: "shipping_international" },
										},
										then: { out: "shipping_done", error: null },
									},
									shipping_domestic: { type: "end", result: "Shipping" },
									shipping_international: { type: "end", result: "Other quotes" },
									shipping_done: {
										type: "end",
										result: "{{nodes.shipping_quotes.output.domestic.result}}",
									},
									done: {
										type: "end",
										result:
											"{{nodes.checks.output.inventory.result}} and {{nodes.checks.output.shipping.result}}",
									},
								},
							})
							const firing = await client.automations.run(workflow.id)
							const current = () => client.automationRuns.retrieve(firing.id)
							await expect.poll(current, { timeout: 15_000 }).toMatchObject({
								status: "waiting",
								branch_waits: [{ node: "inventory" }, { node: "shipping" }],
							})
							await withDashboard(apiFetch, (origin) =>
								withChrome(chrome, async (browser) => {
									const { click, text } = connectionControls(browser)
									const answer = (message: string) =>
										until(
											() =>
												browser.evaluate<boolean>(`(() => {
								const button = document.querySelector('button[aria-label="Approve Purchase review · Run #1 · ${message}"]');
								if (!button || button.disabled) return false;
								button.click(); return true;
							})()`),
											`approving ${message}`,
										)
									await browser.send("Page.navigate", { url: `${origin}/automations/approvals` })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await text("Review inventory order")
									await text("Review shipping quote")
									await answer("Review inventory order")
									await expect.poll(current, { timeout: 15_000 }).toMatchObject({
										status: "waiting",
										branch_waits: [{ node: "shipping" }],
									})
									await answer("Review shipping quote")
									await text("No pending approvals.")
									await expect.poll(current, { timeout: 15_000 }).toMatchObject({
										status: "succeeded",
										result: "Inventory and Shipping",
										session_id: null,
									})
									const report = await current()
									const shipping = report.steps?.[0]?.branch_runs?.["shipping"]
									assert.ok(shipping)
									const branch = await client.automationRuns.retrieve(firing.id, {
										branch_id: shipping,
									})
									const domestic = branch.branch_steps?.steps[1]?.branch_runs?.["domestic"]
									assert.ok(domestic)
									const anchor = `${shipping}-${domestic}-run-step-1`
									await browser.send("Page.navigate", {
										url: `${origin}/automations/${workflow.id}/runs/${report.run}?runs=completed#${anchor}`,
									})
									await until(
										() =>
											browser.evaluate<boolean>(`(() => {
										const step = document.getElementById(${JSON.stringify(anchor)});
										return step?.textContent?.includes("shipping_domestic") === true && document.activeElement === step;
									})()`),
										"the focused step in the linked nested branch",
									)
								}),
							)
						} finally {
							await client.close()
						}
					})
				}).pipe(Effect.provideService(IsSupportedAgentModel, () => true)),
			),
		)
	},
)
