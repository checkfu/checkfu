import assert from "node:assert/strict"
import { DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS } from "@checkfu/domain/Automation"
import { Checkfu, secret } from "@checkfu/sdk"
import { AutomationId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { AutomationToolCatalog } from "../../api/src/Workflow/AutomationTool.ts"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	JudgmentNetworkInTest,
	makeTestServer,
	TEST_API_KEY,
} from "../../mcp/test/helpers/McpHarness.ts"
import type { JsonAutomationRun } from "../src/api.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"previews a draft workflow and saves its graph through the production dashboard",
	{ timeout: 150_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify the workflow in Chrome")
		await Effect.runPromise(
			Effect.gen(function* () {
				const decisions: Array<unknown> = []
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
					Effect.provideService(AutomationToolCatalog, () => Effect.succeed([])),
					Effect.provideService(JudgmentNetworkInTest, async (url, init) => {
						decisions.push(await new Request(url, init).json())
						return Response.json({
							answers: { answer: { type: "noul", noul: 0.1 } },
							usage: { input_tokens: 10 },
						})
					}),
				)
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const agent = await client.agents.create({ name: "Reviewer", model: "fixture" })
					const env = await client.environments.create({ name: "Workspace" })
					const toolUrl = "https://tools.example.com/mcp"
					const vault = await client.vaults.create({ display_name: "Review tools" })
					const credential = await client.vaults.credentials.create(vault.id, {
						display_name: "Review tool account",
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: [toolUrl] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: secret("review-tool-fixture"),
						},
					})
					const automation = await client.automations.create(
						{
							name: "Incoming issue workflow",
							agent: agent.id,
							environment_id: env.id,
							initial_events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Review {{trigger.body.title}}." }],
								},
							],
						},
						{ idempotencyKey: "automation-workflow-browser" },
					)
					const manualRunKeys: Array<string> = []
					const replayReads = Promise.withResolvers<void>()
					let bypassReceipt: { readonly id: string; readonly run: number } | undefined
					let bypassPath: string | undefined
					const bypassAttempts: Array<{ key: string; start: string | null }> = []
					let followedApproval: { automation: string; run: string } | undefined
					let approvalPosts = 0
					let approvalAccepted = false
					let runningRead = false
					let heldWorkflowResponse:
						| {
								readonly path: string
								readonly received: PromiseWithResolvers<void>
								readonly release: PromiseWithResolvers<void>
						  }
						| undefined
					const holdWorkflowResponse = (path: string) => {
						const received = Promise.withResolvers<void>()
						const release = Promise.withResolvers<void>()
						heldWorkflowResponse = { path, received, release }
						return { received: received.promise, release: () => release.resolve() }
					}
					const dashboardFetch: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						const { pathname, searchParams } = new URL(request.url)
						if (
							request.method === "GET" &&
							bypassReceipt !== undefined &&
							(pathname === `/v1/automations/${automation.id}/runs/${bypassReceipt.run}` ||
								pathname === `/v1/automation_runs/${bypassReceipt.id}` ||
								pathname === `/v1/automations/${automation.id}/runs`)
						) {
							await replayReads.promise
						}
						const followedApprovalPost =
							request.method === "POST" &&
							followedApproval !== undefined &&
							pathname === `/v1/automation_runs/${followedApproval.run}/approval`
						if (followedApprovalPost) {
							approvalPosts += 1
						}
						const response = await apiFetch(request)
						if (request.method === "POST" && heldWorkflowResponse?.path === pathname) {
							const held = heldWorkflowResponse
							heldWorkflowResponse = undefined
							expect(response.ok).toBe(true)
							held.received.resolve()
							await held.release.promise
						}
						if (request.method === "POST" && pathname === `/v1/automations/${automation.id}/run`) {
							const key = request.headers.get("idempotency-key")
							assert.ok(key)
							expect(response.status).toBe(201)
							manualRunKeys.push(key)
							if (manualRunKeys.length === 1) {
								await response.body?.cancel()
								return new Response(null, { status: 401 })
							}
						}
						if (request.method === "POST" && pathname === bypassPath) {
							const key = request.headers.get("idempotency-key")
							assert.ok(key)
							expect(response.ok).toBe(true)
							bypassAttempts.push({ key, start: searchParams.get("start") })
							if (bypassAttempts.length === 1) {
								bypassReceipt = await response.json()
								return new Response(null, { status: 401 })
							}
						}
						const follow = followedApproval
						if (follow === undefined || !response.ok) {
							return response
						}
						if (followedApprovalPost) {
							await until(async () => {
								const run = await client.automationRuns.retrieve(follow.run)
								return run.steps.some(({ node, exit }) => node === "review" && exit === "approved")
							}, "the independently committed overview approval")
							approvalAccepted = true
							return Response.json(
								{ error: { message: "The approval response was lost." } },
								{ status: 503 },
							)
						}
						if (
							request.method !== "GET" ||
							pathname !== `/v1/automations/${follow.automation}/runs` ||
							!approvalAccepted ||
							runningRead
						) {
							return response
						}
						const page: { data: ReadonlyArray<JsonAutomationRun>; next_page: string | null } =
							await response.clone().json()
						if (!page.data.some(({ id }) => id === follow.run)) {
							return response
						}
						runningRead = true
						await response.body?.cancel()
						return Response.json({
							...page,
							data: page.data.map(({ wait, result, ...run }) =>
								run.id === follow.run ? { ...run, status: "running" } : { ...run, wait, result },
							),
						})
					}
					await withDashboard(dashboardFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const { saveWorkflow } = connectionControls(browser)
							const click = (label: string) =>
								until(
									() =>
										evaluate<boolean>(`Array.from(document.querySelectorAll("button")).some(button => {
							if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
							button.click()
							return true
						})`),
									label,
								)
							const fill = async (id: string, text: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
							const field = document.getElementById(${JSON.stringify(id)})
							if (!field || field.disabled) return false
							field.focus()
							field.select()
							return true
						})()`),
									id,
								)
								await send("Input.insertText", { text })
							}
							const expectConditionFrozen = async (value: string) => {
								await evaluate(`(() => {
									const field = document.getElementById("workflow-if_1-value")
									field.focus()
									field.select()
								})()`)
								await send("Input.insertText", { text: "{{trigger.body.changedWhileWaiting}}" })
								expect(
									await evaluate(`({
									value: document.getElementById("workflow-if_1-value").value,
									compareDisabled: document.getElementById("workflow-if_1-value").disabled,
									exitDisabled: document.getElementById("workflow-if_1-Otherwise").disabled,
								})`),
								).toEqual({ value, compareDisabled: true, exitDisabled: true })
							}
							const chooseField = (id: string, path: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
										const field = document.getElementById(${JSON.stringify(id)})
										if (!(field instanceof HTMLSelectElement) || field.disabled || ![...field.options].some(option => option.value === ${JSON.stringify(path)})) return false
										field.value = ${JSON.stringify(path)}
										field.dispatchEvent(new Event("change", { bubbles: true }))
										return true
									})()`),
									`choosing ${path} in ${id}`,
								)
							const see = (text: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.body?.textContent?.includes(${JSON.stringify(text)}) === true`,
										),
									text,
								)

							const signIn = new URL("/sign-in", origin)
							signIn.searchParams.set("redirect", `/automations/${automation.id}`)
							await send("Page.navigate", { url: signIn.href })
							try {
								await enterDashboardKey(browser, TEST_API_KEY)
							} catch (error) {
								const page = await evaluate(
									`({ path: location.pathname, text: document.body?.innerText })`,
								)
								throw new Error(
									`Dashboard sign-in did not load: ${JSON.stringify({ page, errors: browser.errors })}`,
									{ cause: error },
								)
							}
							await click("Sign in")
							await click("Edit workflow")
							try {
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const recipes = [...document.querySelectorAll("summary")].find(summary => summary.textContent.trim() === "Start with a recipe")
										if (!recipes) return false
										recipes.parentElement.open = true
										return true
									})()`),
									"the workflow recipe gallery",
								)
							} catch (error) {
								const page = await evaluate(
									`({ path: location.pathname, text: document.body?.innerText })`,
								)
								throw new Error(
									`Workflow editor did not open: ${JSON.stringify({ page, errors: browser.errors })}`,
									{ cause: error },
								)
							}
							await click("Revise a draft against criteria")
							await see("next_action")
							await click("Cancel")
							await click("Keep editing")
							await see("next_action")
							expect(await client.automations.retrieve(automation.id)).toMatchObject({
								revision: automation.revision,
								start: "agent",
							})
							await click("Cancel")
							await click("Discard changes")
							await click("Edit workflow")
							await click("Edit workflow YAML")
							const pristineYaml = await until(
								() =>
									evaluate<string | undefined>(`document.getElementById("workflow-yaml")?.value`),
								"the pristine workflow YAML",
							)
							await click("Cancel")
							await click("Edit workflow")
							await click("Edit workflow YAML")
							await fill(
								"workflow-yaml",
								[
									"start: lookup",
									"nodes:",
									"  lookup:",
									"    type: tool",
									`    vault_id: ${vault.id}`,
									`    credential_id: ${credential.id}`,
									`    target: { type: mcp, url: '${toolUrl}', name: missing_tool }`,
									"    arguments: {}",
									"    then: { out: finish, error: null }",
									"  finish: { type: end }",
								].join("\n"),
							)
							await click("Check MCP tools")
							await see("lookup — The selected MCP tool is unavailable.")
							expect(
								await evaluate<boolean>(
									`[...document.querySelectorAll('a[href="/vaults"][target="_blank"]')].some(link => link.textContent === "Open Vaults")`,
								),
							).toBe(true)
							const editedYaml = `${pristineYaml.trimEnd()}\n# Keep this workflow draft\n`
							await fill("workflow-yaml", editedYaml)
							await until(
								() =>
									evaluate<boolean>(
										'!document.body.textContent.includes("The selected MCP tool is unavailable.")',
									),
								"clearing the result when the draft changes",
							)
							await click("Check MCP tools")
							await see("This workflow has no MCP tools to check.")
							await click("Cancel")
							await click("Keep editing")
							expect(
								await evaluate<string>(`document.getElementById("workflow-yaml")?.value`),
							).toBe(editedYaml)
							expect((await client.automations.retrieve(automation.id)).revision).toBe(
								automation.revision,
							)
							await click("Cancel")
							await click("Discard changes")
							await click("Edit workflow")
							const openInsertion = () =>
								until(
									() =>
										evaluate<boolean>(`(() => {
										const control = document.querySelector("#workflow-add-step")
										if (!control) return false
										if (!control.open) control.querySelector("summary").click()
										return control.open
									})()`),
									"opening the step insertion form",
								)
							const addStepBeforeAgent = async (kind: "if" | "yes_no") => {
								await openInsertion()
								await chooseField("workflow-step-kind", kind)
								await chooseField("workflow-step-position", "agent")
								await click("Insert step")
							}
							await addStepBeforeAgent("yes_no")
							await fill("workflow-decide_1-model", "fixture-decision")
							await fill("workflow-decide_1-input", "{{trigger.body.summary}}")
							await fill("workflow-sample", JSON.stringify({ summary: "Package delivered." }))
							await click("Test workflow")
							await until(() => decisions.length === 1, "the decision model received the preview")
							expect(decisions).toEqual([
								{
									model: "fixture-decision",
									state: "Package delivered.",
									questions: {
										answer: {
											type: "noul",
											instructions: "Does this need a maintainer's attention?",
										},
									},
								},
							])
							expect((await client.automations.retrieve(automation.id)).revision).toBe(
								automation.revision,
							)
							expect((await client.sessions.list()).data).toEqual([])
							await click("Cancel")
							await click("Discard changes")
							await click("Edit workflow")
							await addStepBeforeAgent("if")
							const focusedStep = (name: string) =>
								until(
									() =>
										evaluate<boolean>(`document.activeElement?.matches('[aria-labelledby="automation-workflow-heading"] h3') === true &&
											document.activeElement.textContent.trim() === ${JSON.stringify(name)}`),
									"focus on the editable " + name + " step",
									3500,
								)
							await focusedStep("if_1")
							await click("Remove")
							await click("Keep step")
							await click("Show map")
							await addStepBeforeAgent("yes_no")
							await focusedStep("decide_1")
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const node = document.querySelector('[aria-label="Workflow map"] button[title="decide_1"]');
										const editor = document.querySelector('[aria-label="Selected workflow node"]');
										const remove = editor?.querySelector('button[aria-label="Remove decide_1"]');
										if (node?.getAttribute('aria-pressed') !== 'true' || !editor?.contains(document.activeElement) ||
											!editor.querySelector('#workflow-decide_1-ask') || !remove) return false;
										remove.click();
										return true;
									})()`),
								"review removal of the newly selected question in the map",
							)
							await click("Remove step")
							await focusedStep("Start agent")
							await until(
								() =>
									evaluate<boolean>(`document.querySelector('[aria-label="Workflow map"] button[title="agent"]')?.getAttribute('aria-pressed') === 'true' &&
										document.querySelector('[aria-label="Workflow map"] button[title="decide_1"]') === null`),
								"the map selects the surviving step",
							)
							await click("Show list")
							await click("Edit workflow YAML")
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById("workflow-yaml")?.value.includes("if_1:") === true`,
									),
								"loading the workflow YAML",
							)
							await click("Use YAML in editor")
							await until(
								() => evaluate<boolean>(`document.getElementById("workflow-yaml") === null`),
								"applying the workflow YAML",
							)
							await fill("workflow-sample", "{")
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById("workflow-reference")?.disabled === true`,
									),
								"disabling trigger-field choices until the sample is valid JSON",
							)
							await click("Test workflow")
							await until(
								() =>
									evaluate<boolean>(
										`document.getElementById("workflow-sample-error")?.textContent === "Enter valid JSON."`,
									),
								"saying which field is not valid JSON",
							)
							await fill("workflow-sample", '"opened"')
							await chooseField("workflow-if_1-field", "trigger.body")
							expect(
								await evaluate<string>(`document.getElementById("workflow-if_1-value")?.value`),
							).toBe("{{trigger.body}}")
							const heldPreview = holdWorkflowResponse("/v1/automations/test")
							try {
								await click("Test workflow")
								await heldPreview.received
								await expectConditionFrozen("{{trigger.body}}")
							} finally {
								heldPreview.release()
							}
							await see("Would start agent")
							await fill("workflow-sample", '{"request":{"state":"closed"},"title":"Log in"}')
							await chooseField("workflow-if_1-field", "trigger.body.request.state")
							expect(
								await evaluate<string>(`document.getElementById("workflow-if_1-value")?.value`),
							).toBe("{{trigger.body.request.state}}")
							await click("Test workflow")
							await see("Would skip")
							await fill("workflow-sample", '{"request":{"state":"opened"},"title":"Log in"}')
							await chooseField("workflow-reference", "trigger.body.title")
							await click("Test workflow")
							await see("Would start agent")
							await see("Review Log in.Log in")
							await fill(
								"workflow-sample",
								'{"request":{"ready":true,"attempts":3},"title":"Log in"}',
							)
							await chooseField("workflow-if_1-field", "trigger.body.request.ready")
							await fill("workflow-if_1-to", "true")
							await click("Test workflow")
							await see("Would skip")
							await chooseField("workflow-if_1-type", "boolean")
							await chooseField("workflow-if_1-to", "true")
							await click("Test workflow")
							await see("Would start agent")
							await chooseField("workflow-if_1-field", "trigger.body.request.attempts")
							await chooseField("workflow-if_1-operator", "gte")
							await fill("workflow-if_1-to", "3")
							await click("Test workflow")
							await see("Would start agent")
							await fill(
								"workflow-sample",
								'{"request":{"ready":true,"attempts":2},"title":"Log in"}',
							)
							await click("Test workflow")
							await see("Would skip")
							await chooseField("workflow-if_1-field", "trigger.body.request.ready")
							await chooseField("workflow-if_1-operator", "exists")
							await click("Test workflow")
							await see("Would start agent")
							await chooseField("workflow-if_1-operator", "equals")
							await chooseField("workflow-if_1-type", "boolean")
							await chooseField("workflow-if_1-to", "true")
							expect((await client.automations.retrieve(automation.id)).run_count).toBe(0)
							expect((await client.sessions.list()).data).toEqual([])
							const heldSave = holdWorkflowResponse(`/v1/automations/${automation.id}`)
							try {
								await click("Save workflow")
								await heldSave.received
								await expectConditionFrozen("{{trigger.body.request.ready}}")
							} finally {
								heldSave.release()
							}
							await until(
								async () => (await client.automations.retrieve(automation.id)).start === "if_1",
								"the saved workflow",
							)
							expect(await client.automations.retrieve(automation.id)).toMatchObject({
								nodes: {
									if_1: {
										cases: [
											{
												when: {
													all: [
														{ value: "{{trigger.body.request.ready}}", op: "equals", to: true },
													],
												},
											},
										],
									},
								},
							})
							const recoverRun = async (action: string, beforeRetry: () => Promise<void>) => {
								const workflowDocument = await evaluate<number>("performance.timeOrigin")
								await click(action)
								await until(
									() => evaluate<boolean>(`document.activeElement?.getAttribute("name") === "key"`),
									`the focused sign-in form after ${action}`,
								)
								expect(
									await evaluate<number>(
										'fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)',
									),
								).toBe(204)
								await send("Input.insertText", { text: TEST_API_KEY })
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.textContent.trim() === "Retry run"`),
									"focus on the explicit Workflow run retry",
								)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(workflowDocument)
								await beforeRetry()
								await click("Retry run")
							}
							await recoverRun("Run now", async () => {
								expect((await client.automations.retrieve(automation.id)).run_count).toBe(1)
								expect(manualRunKeys).toHaveLength(1)
							})
							await until(() => manualRunKeys.length === 2, "the retried Workflow run request")
							expect(manualRunKeys).toEqual([expect.any(String), manualRunKeys[0]])
							await see("Skipped")
							await until(
								() =>
									evaluate<boolean>(`(() => {
											const path = Array.from(document.querySelectorAll("summary")).find(summary => summary.textContent.trim() === "Show path")
											if (!path) return false
											path.click()
											return path.parentElement.open
										})()`),
								"showing the run path",
							)
							const runs = await client.automationRuns.list({
								automation_id: AutomationId.make(automation.id),
								status: "skipped",
							})
							expect(runs.data).toMatchObject([{ run: 1, status: "skipped", session_id: null }])
							const [skipped] = runs.data
							assert.ok(skipped)
							bypassPath = `/v1/automation_runs/${skipped.id}/rerun`
							try {
								await recoverRun("Run anyway", async () => {
									expect((await client.automations.retrieve(automation.id)).run_count).toBe(2)
									expect(bypassAttempts).toEqual([{ key: expect.any(String), start: "agent" }])
								})
								await until(
									() => bypassAttempts.length === 2,
									"the retried Workflow replay request",
								)
								expect(bypassAttempts).toEqual([bypassAttempts[0], bypassAttempts[0]])
								const queued = await until(() => bypassReceipt, "the real replay receipt")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('[aria-label="Latest requested run"]')
										?.textContent.includes("Run #${queued.run} is queued.") === true`),
									"the replay is acknowledged before either read completes",
								)
							} finally {
								replayReads.resolve()
							}
							const bypassed = await until(async () => {
								const started = await client.automationRuns.list({
									automation_id: AutomationId.make(automation.id),
									status: "started",
								})
								return started.data.find((run) => run.rerun_of === skipped.id)
							}, "the Run anyway replay")
							expect(bypassed.run).toBe(2)
							expect((await client.automations.retrieve(automation.id)).run_count).toBe(2)
							expect(bypassed.steps).toMatchObject([
								{ node: "agent", agent: { id: agent.id, version: agent.version } },
							])
							await send("Page.navigate", {
								url: new URL(`/automations/${automation.id}/runs/${bypassed.run}`, origin).href,
							})
							const revisionPath = await until(
								() =>
									evaluate<
										string | undefined
									>(`[...document.querySelectorAll('[aria-label="Workflow path"] a')]
										.find((link) => link.textContent === ${JSON.stringify(`Agent version ${agent.version}`)})
										?.getAttribute("href")`),
								"the Agent revision link in the exact run history",
							)
							expect(revisionPath).toBe(`/agents/${agent.id}?version=${agent.version}`)
							const overviewPath = `/automations/${automation.id}`
							await send("Page.navigate", { url: new URL(overviewPath, origin).href })
							await until(
								() =>
									evaluate<boolean>(`location.pathname === ${JSON.stringify(overviewPath)} &&
										document.querySelector("main h1")?.textContent?.trim() === ${JSON.stringify(automation.name)}`),
								"the Automation overview after reading the exact run",
							)
							const current = await client.automations.retrieve(automation.id)
							await client.automations.update(automation.id, {
								revision: current.revision,
								start: "gate",
								nodes: {
									gate: {
										type: "decide",
										input: "Issue selected for review",
										question: { type: "yes_no", ask: "Review this issue?" },
										then: { yes: "agent", no: null, unsure: null },
									},
									agent: { type: "agent" },
								},
							})
							const queued = await client.automations.run(automation.id)
							expect((await client.automationRuns.retrieve(queued.id)).steps[0]?.exit).toBe("no")
							await send("Page.reload")
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const row = [...document.querySelectorAll("tbody tr")].find(
											(row) => row.cells[0]?.textContent.trim() === ${JSON.stringify(`#${queued.run}`)},
										)
										const path = [...(row?.querySelectorAll("summary") ?? [])].find(
											(summary) => summary.textContent.trim() === "Show path",
										)
										if (!path?.parentElement) return false
										if (!path.parentElement.open) path.click()
										return path.parentElement.open
									})()`),
								"opening the decision run path",
							)
							await see("Label decision at gate")
							const pathLayout = await evaluate<{
								fullRow: boolean
								belowSummary: boolean
							}>(`(() => {
								const table = document.querySelector('[aria-label="Runs"] table')
								const summary = [...table.tBodies[0].rows].find(
									row => row.cells[0]?.textContent.trim() === ${JSON.stringify(`#${queued.run}`)},
								)
								const panel = summary?.nextElementSibling?.querySelector(
									${JSON.stringify(`[aria-label="Path for run #${queued.run}"]`)},
								)
								return {
									fullRow: panel?.closest('td').colSpan === table.tHead.rows[0].cells.length,
									belowSummary: !!panel && panel.getBoundingClientRect().top >= summary.getBoundingClientRect().bottom,
								}
							})()`)
							expect(pathLayout).toEqual({ fullRow: true, belowSummary: true })
							for (const width of [1280, 1440, 1536]) {
								await send("Emulation.setDeviceMetricsOverride", {
									width,
									height: 900,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await until(() => evaluate<boolean>(`innerWidth === ${width}`), `viewport ${width}`)
								const runTableSize = await evaluate<{ viewport: number; content: number }>(`(() => {
									const viewport = document.querySelector('[aria-label="Runs"] table')?.parentElement
									return { viewport: viewport?.clientWidth ?? 0, content: viewport?.scrollWidth ?? 0 }
								})()`)
								expect(runTableSize.viewport).toBeGreaterThan(0)
								expect(runTableSize.content, `run history at ${width}px`).toBeLessThanOrEqual(
									runTableSize.viewport,
								)
							}
							const pathId = JSON.stringify(`automation-run-path-${queued.run}`)
							await evaluate(`[...document.querySelectorAll("summary")]
								.find(summary => summary.getAttribute("aria-controls") === ${pathId}).focus()`)
							const enterPath = async () => {
								const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
								await send("Input.dispatchKeyEvent", { type: "keyDown", ...key, text: "\r" })
								await send("Input.dispatchKeyEvent", { type: "keyUp", ...key })
							}
							await enterPath()
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const control = document.activeElement
									const panel = document.getElementById(${pathId})
									return control.getAttribute("aria-controls") === ${pathId} &&
										!control.parentElement.open && panel.closest("tr").hidden
								})()`),
								"the keyboard collapses the run path and keeps focus on its disclosure",
							)
							await enterPath()
							await see("Label decision at gate")
							await send("Emulation.clearDeviceMetricsOverride")
							await click("Show map")
							const exits = await until(
								() =>
									evaluate<Array<Array<string>> | undefined>(`(() => {
									const paths = document.querySelector('[aria-label="Branch paths"]');
									return paths && [...paths.querySelectorAll("dt")].map(term =>
										[term.textContent.trim(), term.nextElementSibling.textContent.trim()]);
								})()`),
								"the named paths from the saved decision",
							)
							const savedGate = (await client.automations.retrieve(automation.id)).nodes.gate
							expect(savedGate).toMatchObject({
								type: "decide",
								then: { yes: "agent", no: null, unsure: null },
							})
							expect(exits).toEqual([
								["yes", "agent"],
								["no", "End workflow"],
								["unsure", "End workflow"],
							])
							const overviewMap = `document.querySelector('section[aria-labelledby="automation-workflow-heading"] [aria-label="Workflow map"]')`
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const map = ${overviewMap};
									const gate = map?.querySelector('button[title="gate"][aria-pressed="true"]');
									if (!gate || !map.querySelector('svg path')) return false;
									gate.focus();
									return document.activeElement === gate;
								})()`),
								"the saved decision has focus on the workflow map",
							)
							const right = { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 }
							await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...right })
							await send("Input.dispatchKeyEvent", { type: "keyUp", ...right })
							await until(
								() =>
									evaluate<boolean>(`${overviewMap}?.contains(document.activeElement) === true &&
									document.activeElement.title === 'agent' &&
									document.activeElement.getAttribute('aria-pressed') === 'false'`),
								"the saved Agent step can be reached without changing the selected step",
							)
							await enterPath()
							await until(
								() =>
									evaluate<boolean>(
										`${overviewMap}?.querySelector('button[title="agent"]')?.getAttribute('aria-pressed') === 'true'`,
									),
								"Enter selects the saved Agent step",
							)
							await click("Show list")
							await until(
								() =>
									evaluate<boolean>(`(() => {
								const label = Array.from(document.querySelectorAll("summary")).find(summary => summary.textContent.trim() === "Label decision at gate")
								if (!label) return false
								label.parentElement.parentElement.open = true
								label.click()
								const choice = label.parentElement.querySelector("select")
								if (!choice) return false
								choice.value = "yes"
								choice.dispatchEvent(new Event("change", { bubbles: true }))
								return true
							})()`),
								"selecting the expected decision answer",
							)
							await click("Save answer")
							await see("Answer saved")
							await click("Compare thresholds")
							await see("1 labelled examples")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const slider = document.querySelector('input[type="range"]')
									if (!(slider instanceof HTMLInputElement) || slider.max === "0") return false
									slider.value = slider.max
									slider.dispatchEvent(new Event("input", { bubbles: true }))
									return true
								})()`),
								"selecting the highest historical threshold",
							)
							await see("95% threshold")
							await click("Clear labels")
							await click("Keep labels")
							await see("1 labelled examples")
							await click("Clear labels")
							await click("Clear decision labels")
							await see("Decision labels cleared.")
							expect((await client.automations.calibration(automation.id, "gate")).samples).toBe(0)
							await click("Edit triggers")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const field = document.getElementById("platform-event")
									if (!field || field.disabled) return false
									field.value = "memory_store.created"
									field.dispatchEvent(new Event("change", { bubbles: true }))
									return true
								})()`),
								"selecting the platform event",
							)
							await fill("platform-event-dedupe", "{{trigger.body.resource.id}}")
							await click("Add event")
							await fill("poll-url", "https://poll.example.com/feed")
							await fill("poll-interval", "86400")
							await fill("poll-cursor", "offset")
							await click("Save triggers")
							await until(async () => {
								const saved = await client.automations.retrieve(automation.id)
								return (
									saved.platform_triggers?.[0]?.event === "memory_store.created" &&
									saved.polling?.every_seconds === 86_400 &&
									"cursor_parameter" in saved.polling &&
									saved.polling.cursor_parameter === "offset"
								)
							}, "saving the event and polling triggers")
							await send("Page.reload")
							await see("memory_store.created")
							await see("Every 86400 seconds")
							const beforeCatalog = await client.automations.retrieve(automation.id)
							assert.ok(beforeCatalog.revision !== undefined)
							const pollCredential = await client.vaults.credentials.create(vault.id, {
								display_name: "Issue poll account",
								auth: {
									type: "static_secret",
									scope: {
										match: "prefix",
										targets: ["https://api.github.com/repos/fixture/sample/issues"],
									},
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: secret("catalog-poll-browser-fixture"),
								},
							})
							const catalogPoll = {
								kind: "catalog",
								source: "github",
								poll: "updated_issues",
								inputs: { owner: "fixture", repo: "sample" },
								credential: { vault_id: vault.id, credential_id: pollCredential.id },
								every_seconds: 86_400,
							} as const
							await client.automations.update(automation.id, {
								revision: beforeCatalog.revision,
								polling: catalogPoll,
							})
							await send("Page.reload")
							await click("Edit triggers")
							await until(
								() =>
									evaluate<boolean>(`document.getElementById("poll-source")?.value === "github" &&
									document.getElementById("poll-recipe")?.value === "updated_issues"`),
								"the saved catalog source and recipe",
							)
							await fill("poll-interval", "7200")
							await click("Save triggers")
							await until(async () => {
								const saved = await client.automations.retrieve(automation.id)
								return saved.polling?.every_seconds === 7200
							}, "saving the Dashboard catalog poll interval")
							expect((await client.automations.retrieve(automation.id)).polling).toEqual({
								...catalogPoll,
								every_seconds: 7200,
							})
							await click("Edit triggers")
							await click("Remove catalog poll")
							await click("Save triggers")
							await until(async () => {
								const saved = await client.automations.retrieve(automation.id)
								return saved.polling === undefined
							}, "removing the catalog poll")
							await see("Edit triggers")
							const review = await client.automations.create(
								{
									name: "Inbox workflow",
									agent: agent.id,
									environment_id: env.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Review the request." }],
										},
									],
								},
								{ idempotencyKey: "automation-approval-inbox-browser" },
							)

							await send("Page.navigate", {
								url: new URL(`/automations/${review.id}`, origin).href,
							})
							await click("Edit workflow")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const recipe = [...document.querySelectorAll('[aria-labelledby="automation-workflow-heading"] summary')]
										.find(item => item.textContent.trim() === 'Start with a recipe');
									if (!recipe) return false;
									if (!recipe.parentElement.open) recipe.click();
									return recipe.parentElement.open;
								})()`),
								"the recipe gallery for a blank workflow",
							)
							await click("Require approval before running")
							await until(
								() =>
									evaluate<boolean>(`document.activeElement?.matches('[aria-label="Selected workflow node"] h3') === true &&
									document.activeElement.textContent.trim() === 'review'`),
								"focus on the approval step after choosing the recipe",
							)
							const approvalMessage = "Approve the issue assignment"
							const timeout = 3 * DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS
							await fill("workflow-review-message", approvalMessage)
							await fill("workflow-review-timeout", "0")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const timeout = document.getElementById('workflow-review-timeout');
									const save = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Save workflow');
									return timeout?.value === '0' && timeout?.getAttribute('aria-invalid') === 'true' && save?.disabled === true;
								})()`),
								"the invalid approval timeout stays visible and blocks saving",
							)
							expect((await client.automations.retrieve(review.id)).revision).toBe(review.revision)
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const ending = document.querySelector('[aria-label="Workflow map"] button[title="done"]');
									if (!ending) return false;
									ending.click();
									return true;
								})()`),
								"selecting the end step in the branching map",
							)
							await fill("workflow-done-result", "Approved: {{trigger.body.subject}}")
							await click("Open review")
							await until(
								() =>
									evaluate<boolean>(`document.activeElement?.id === 'workflow-review-timeout' &&
									document.activeElement.value === '0'`),
								"focus returns to the unsaved invalid timeout",
							)
							await fill("workflow-review-timeout", String(timeout))
							await fill("workflow-review-message", " ")
							await click("Save workflow")
							await see("Write what review asks the approver, then save.")
							await fill("workflow-review-message", approvalMessage)
							await chooseField("workflow-review-approved", "done")
							await click("Save workflow")
							await see("agent: nothing leads to this node.")
							expect(await client.automations.retrieve(review.id)).toMatchObject({
								revision: review.revision,
								nodes: review.nodes,
							})
							expect(
								await evaluate<string>(`document.getElementById("workflow-review-message").value`),
							).toBe(approvalMessage)
							await chooseField("workflow-review-declined", "agent")
							await chooseField("workflow-review-timed_out", "")
							await click("Save workflow")
							const reviewed = await until(async () => {
								const saved = await client.automations.retrieve(review.id)
								return saved.revision > review.revision ? saved : undefined
							}, "the edited approval definition")
							expect(reviewed.revision).toBe(review.revision + 1)
							expect(reviewed.nodes).toEqual({
								...review.nodes,
								done: { type: "end", result: "Approved: {{trigger.body.subject}}" },
								review: {
									type: "approve",
									message: approvalMessage,
									timeout,
									then: { approved: "done", declined: "agent", timed_out: null },
								},
							})
							const readOnlyFacts = (step: string) =>
								until(
									() =>
										evaluate<Array<[string, string]> | undefined>(`(() => {
											const selected = document.querySelector('[aria-label="Selected workflow node"]');
											if (!selected?.querySelector('strong') ||
												selected.querySelector('strong').textContent.trim() !== ${JSON.stringify(step)} ||
												!selected.querySelector('details:not([open]) pre')) return undefined;
											return [...selected.querySelectorAll('dt')].map(label =>
												[label.textContent.trim(), label.nextElementSibling.textContent.trim()]);
										})()`).then((facts) => (facts?.length ? facts : undefined)),
									`the saved ${step} details without opening JSON`,
								)
							const selectPreviewNode = (step: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
									const workflow = document.querySelector('section[aria-labelledby="automation-workflow-heading"]');
									if (![...(workflow?.querySelectorAll("button") ?? [])].some(button => button.textContent.trim() === "Edit workflow")) return false;
									const button = [...document.querySelectorAll('[aria-label="Workflow map"] button')].find(button => button.title === ${JSON.stringify(step)});
									if (!button) return false;
									if (button.getAttribute("aria-pressed") !== "true") button.click();
									return button.getAttribute("aria-pressed") === "true";
								})()`),
									`selecting the saved ${step} step`,
								)
							await selectPreviewNode("review")
							expect(await readOnlyFacts("review")).toEqual([
								["Approval message", approvalMessage],
								["Step timeout", "3 days"],
								["When approved", "done"],
								["When declined", "agent"],
								["When time runs out", "End workflow"],
							])
							await selectPreviewNode("done")
							expect(await readOnlyFacts("done")).toEqual([
								["Run result", "Approved: {{trigger.body.subject}}"],
							])
							const requestedAt = Date.now()
							const waiting = await client.automations.runWithInput(review.id, {
								input: { subject: "Issue assignment" },
							})
							await until(
								async () =>
									(await client.automationRuns.list({ wait_kind: "approval" })).data.some(
										({ id }) => id === waiting.id,
									),
								"recording the workflow approval",
							)
							await send("Page.navigate", {
								url: new URL(`/automations/${review.id}/runs/${waiting.run}`, origin).href,
							})
							const expiresAt = await until(
								() =>
									evaluate<string | undefined>(
										`document.querySelector('[aria-label="Run details"] p time')?.dateTime`,
									),
								"the approval deadline in run details",
							)
							const runDeadlineMs = timeout * 1000
							expect(Date.parse(expiresAt)).toBeGreaterThanOrEqual(requestedAt + runDeadlineMs)
							expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + runDeadlineMs)
							await send("Page.navigate", { url: new URL("/automations/approvals", origin).href })
							try {
								await see("Approve the issue assignment")
							} catch (error) {
								const page = await evaluate(
									`({ path: location.pathname, text: document.body?.innerText })`,
								)
								throw new Error(
									`Approval inbox did not load: ${JSON.stringify({ page, errors: browser.errors })}`,
									{ cause: error },
								)
							}
							await click("Approve")
							await see("No pending approvals.")
							expect(await client.automationRuns.retrieve(waiting.id)).toMatchObject({
								status: "succeeded",
								result: "Approved: Issue assignment",
							})
							await send("Page.navigate", {
								url: new URL(`/automations/${review.id}`, origin).href,
							})
							await click("Rerun")
							const replay = await until(async () => {
								const runs = await client.automationRuns.list({
									automation_id: AutomationId.make(review.id),
									status: "waiting",
								})
								return runs.data.find((run) => run.rerun_of === waiting.id)
							}, "the approval replay")
							await until(
								() =>
									evaluate<boolean>(`document.querySelector('[aria-label="Latest requested run"]')
									?.textContent.includes("Run #${replay.run} is waiting.") === true`),
								"the replay is presented as waiting for approval",
							)
							followedApproval = { automation: review.id, run: replay.id }
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 844,
								deviceScaleFactor: 1,
								mobile: false,
							})
							const replayPath = `/automations/${review.id}/runs/${replay.run}`
							const replayCard = `[...document.querySelectorAll('[aria-label="Runs"] li')].find(card =>
								card.getClientRects().length > 0 &&
								card.querySelector('a[href=' + JSON.stringify(${JSON.stringify(replayPath)}) + ']'))`
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const card = ${replayCard};
										const approve = [...(card?.querySelectorAll('button') ?? [])]
											.find((button) => button.textContent === "Approve" && !button.disabled);
										if (!approve ||
											document.querySelector('[aria-label="Runs"] table') ||
											document.documentElement.scrollWidth > innerWidth) return false;
										approve.click();
										return true;
									})()`),
								"approving the exact replay from the phone-width history card",
							)
							const replayed = await until(async () => {
								const run = await client.automationRuns.retrieve(replay.id)
								return run.status === "succeeded" ? run : undefined
							}, "the approved replay")
							expect(replayed).toMatchObject({
								rerun_of: waiting.id,
								result: "Approved: Issue assignment",
							})
							await until(
								() =>
									evaluate<boolean>(
										`(${replayCard})?.innerText.includes("Approved: Issue assignment") === true`,
									),
								"the same phone-width history card shows the approved result",
							)
							await send("Emulation.clearDeviceMetricsOverride")
							await until(
								() =>
									evaluate<boolean>(`
										!document.querySelector('[aria-label="Runs"] li') &&
										[...document.querySelectorAll('[aria-label="Runs"] tbody tr')].some(row =>
											row.cells[0]?.textContent === "#${replay.run}" &&
											row.textContent.includes("Approved: Issue assignment")
										)
									`),
								"the replay result after its approval first appeared to be running",
							)
							expect(approvalPosts).toBe(1)
							expect(runningRead).toBe(true)
							await until(
								() =>
									evaluate<boolean>(`document.querySelector('[aria-label="Latest requested run"]')
									?.textContent.includes("Run #${replay.run} completed.") === true`),
								"the acknowledged replay reflects the approval result",
							)
							await send("Page.navigate", {
								url: new URL(`/automations/${review.id}/runs/${replay.run}`, origin).href,
							})
							await until(
								() =>
									evaluate<boolean>(`document.querySelector('[aria-label="Run details"]')
									?.textContent.includes("Approved: Issue assignment") === true &&
									document.querySelector("main h1")?.parentElement?.textContent.includes("Completed") === true &&
									document.querySelector('[aria-label="Workflow path"]')?.textContent.includes("review") === true`),
								"the shareable run link shows the workflow result and path",
							)
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const panel = document.querySelector('details[aria-label="Delivery input"]')
									const summary = panel?.querySelector('summary')
									if (!(summary instanceof HTMLElement)) return false
									if (!panel.open) summary.click()
									return panel.open
								})()`),
								"opening the retained delivery",
							)
							await see('"subject": "Issue assignment"')
							await click("Delete stored delivery")
							await click("Keep delivery")
							expect((await client.automationRuns.delivery(replay.id)).body).toEqual({
								subject: "Issue assignment",
							})
							await click("Delete stored delivery")
							await click("Delete delivery")
							await see("Stored delivery deleted.")
							await expect(client.automationRuns.delivery(replay.id)).rejects.toMatchObject({
								status: 404,
							})
							expect((await client.automationRuns.delivery(waiting.id)).body).toEqual({
								subject: "Issue assignment",
							})
							expect((await client.automationRuns.retrieve(replay.id)).result).toBeUndefined()

							const toDecline = await client.automations.runWithInput(review.id, {
								input: { subject: "Follow-up assignment" },
							})
							await send("Page.navigate", { url: new URL("/automations/approvals", origin).href })
							await see(approvalMessage)
							await click("Decline")
							const declined = await until(async () => {
								const saved = await client.automationRuns.retrieve(toDecline.id)
								return saved.session_id === null ? undefined : saved
							}, "the declined run starts the other branch's Agent Session")
							expect(declined.steps).toEqual(
								expect.arrayContaining([
									expect.objectContaining({ node: "review", exit: "declined" }),
									expect.objectContaining({ node: "agent", type: "agent" }),
								]),
							)
							assert.ok(declined.session_id)
							const declinedSession = await client.sessions.retrieve(declined.session_id)
							expect(declinedSession.automation_run?.run_id).toBe(toDecline.id)
							await until(
								async () =>
									(await client.sessions.events.list(declinedSession.id)).data.some(
										(event) =>
											event.type === "agent.message" &&
											event.content.some(({ text }) => text.includes("Review the request.")),
									),
								"the declined path commits its own Agent reply",
							)
							const parent = await client.automations.create(
								{
									name: "Delegate the inbox review",
									agent: agent.id,
									environment_id: env.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Delegate the review." }],
										},
									],
									start: "done",
									nodes: {
										done: { type: "end" },
									},
								},
								{ idempotencyKey: "automation-delegate-browser" },
							)
							await send("Page.navigate", {
								url: new URL(`/automations/${parent.id}`, origin).href,
							})
							await click("Edit workflow")
							await openInsertion()
							await chooseField("workflow-step-kind", "run")
							await chooseField("workflow-step-position", "entry")
							await chooseField("workflow-run-add-automation", review.id)
							await fill("workflow-run-add-input", '{"subject":"Delegated review"}')
							await click("Insert step")
							await fill("workflow-run_1-input", "{")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const step = document.querySelector('[aria-label="Workflow map"] button[title="done"]');
									if (!step) return false;
									step.click();
									return true;
								})()`),
								"leaving the uncorrected child input to review the result step",
							)
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const error = [...document.querySelectorAll('[role="alert"]')].find(alert =>
										alert.textContent.includes('Complete the step configuration before saving or testing.'));
									const button = error?.querySelector('button');
									if (!button) return false;
									button.focus();
									return document.activeElement === button;
								})()`),
								"keyboard focus on the incomplete step action",
							)
							await enterPath()
							await until(
								() =>
									evaluate<boolean>(`document.activeElement?.matches('[aria-label="Selected workflow node"] h3') === true &&
									document.activeElement.textContent.trim() === 'run_1' &&
									document.getElementById('workflow-run_1-input')?.value === '{'`),
								"focus reaches the incomplete step with its invalid input retained",
								4000,
							)
							expect((await client.automations.retrieve(parent.id)).revision).toBe(parent.revision)
							await fill("workflow-run_1-input", '{"subject":"Delegated review"}')
							await click("Test workflow")
							await see("Would run another Automation")
							expect(
								(
									await client.automationRuns.list({
										automation_id: AutomationId.make(review.id),
										status: "waiting",
									})
								).data,
							).toEqual([])
							await saveWorkflow()
							expect(await client.automations.retrieve(parent.id)).toMatchObject({
								revision: parent.revision + 1,
								start: "run_1",
								nodes: {
									run_1: {
										type: "run",
										automation_id: review.id,
										input: { subject: "Delegated review" },
										then: { out: "done", error: null },
									},
								},
							})
							await click("Run now")
							const approvals = {
								automation_id: AutomationId.make(review.id),
								status: "waiting" as const,
							}
							await until(
								async () => (await client.automationRuns.list(approvals)).data.length === 1,
								"the delegated approval",
							)
							const pending = (await client.automationRuns.list(approvals)).data[0]
							assert.ok(pending)
							expect((await client.automationRuns.delivery(pending.id)).body).toEqual({
								subject: "Delegated review",
							})
							await click("Cancel run")
							await see("Cancelled")
							const cancelledParents = () =>
								client.automationRuns.list({
									automation_id: AutomationId.make(parent.id),
									status: "cancelled",
								})
							const cancelledChildren = () =>
								client.automationRuns.list({
									...approvals,
									status: "cancelled",
								})
							await until(async () => {
								const [parents, children] = await Promise.all([
									cancelledParents(),
									cancelledChildren(),
								])
								return parents.data.length === 1 && children.data.length === 1
							}, "both cancelled runs")
							const [parents, children] = await Promise.all([
								cancelledParents(),
								cancelledChildren(),
							])
							expect(parents.data).toMatchObject([{ status: "cancelled" }])
							expect(children.data).toMatchObject([
								{ status: "cancelled", parent_run_id: parents.data[0]?.id },
							])
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
