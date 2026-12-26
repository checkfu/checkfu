import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import {
	enterDashboardKey,
	goBackWithHeldRestore,
	openDashboardLink,
	until,
	withChrome,
} from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"protects a Workflow draft from navigation until it is saved or discarded",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const agent = await owner.agents.create({ name: "Inventory editor", model: "fixture" })
						const environment = await owner.environments.create({ name: "Inventory workspace" })
						const automation = await owner.automations.create({
							name: "Check room inventory",
							agent: agent.id,
							environment_id: environment.id,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Count the chairs." }] },
							],
						})
						const path = `/automations/${automation.id}`
						const draft = "Check the chair count and flag any damaged seats."
						const savedGraph = {
							start: "done",
							nodes: { done: { type: "end", result: "Inventory confirmed" } },
						}
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send, reload } = browser
								const { click, fill } = connectionControls(browser)
								const settings = () =>
									evaluate<boolean>(
										`[...document.querySelectorAll('main button')].some(button => button.textContent.trim() === 'Edit')`,
									)
								const prompt = () =>
									evaluate<string | undefined>(`document.querySelector('#workflow-prompt')?.value`)
								const at = (url: string) =>
									until(
										() => evaluate<boolean>(`location.pathname === ${JSON.stringify(url)}`),
										`the ${url} route`,
									)
								const key = async (key: string, windowsVirtualKeyCode: number) => {
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key,
										windowsVirtualKeyCode,
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key,
										windowsVirtualKeyCode,
									})
								}
								const review = () =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true && document.activeElement?.textContent.trim() === 'Keep editing'`,
											),
										"the draft review has opened and focused Keep editing",
										5000,
									)
								await send("Page.navigate", { url: `${origin}/automations` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openDashboardLink(evaluate, path)
								await click("Draft workflow")
								await click("Create draft")
								await until(prompt, "the draft editor for an Agent-only Automation")
								await click("Cancel")
								await click("Close draft panel")
								await click("Edit workflow")
								expect(await until(prompt, "the unchanged Workflow editor")).toBe(
									"Count the chairs.",
								)
								await openDashboardLink(evaluate, "/sessions")
								await at("/sessions")
								await evaluate("history.back()")
								await at(path)
								await click("Edit workflow")
								await fill("#workflow-prompt", draft)
								await openDashboardLink(evaluate, "/sessions")
								await review()
								await at(path)
								expect(await settings()).toBe(false)
								await key("Escape", 27)
								await until(
									() =>
										evaluate<boolean>(
											`!document.querySelector('dialog:modal') && document.querySelector('#workflow-prompt')?.value === ${JSON.stringify(draft)}`,
										),
									"the exact draft after choosing to stay",
								)
								expect(await owner.automations.retrieve(automation.id)).toMatchObject({
									revision: automation.revision,
									initial_events: automation.initial_events,
								})
								let unload: unknown
								browser.onEvent("Page.javascriptDialogOpening", (event) => {
									unload = event
								})
								const reloading = reload()
								expect(
									await until(() => unload, "Chrome's beforeunload review", 5000),
								).toMatchObject({ type: "beforeunload" })
								await send("Page.handleJavaScriptDialog", { accept: false })
								await reloading
								expect(await prompt()).toBe(draft)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 720,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const releaseHistory = await goBackWithHeldRestore(evaluate)
								await review()
								expect(await prompt()).toBe(draft)
								expect(
									await evaluate<boolean>(`(() => {
									const { left, right } = document.querySelector('dialog:modal').getBoundingClientRect()
									return left >= 12 && right <= innerWidth - 12
								})()`),
								).toBe(true)
								await click("Discard and leave")
								await releaseHistory()
								await at("/automations")
								await openDashboardLink(evaluate, path)
								await click("Edit workflow")
								expect(await until(prompt, "the Workflow editor after discarding")).toBe(
									"Count the chairs.",
								)
								await fill("#workflow-prompt", draft)
								await click("Edit workflow YAML")
								await fill("#workflow-yaml", JSON.stringify(savedGraph))
								await click("Save workflow")
								const saved = await until(async () => {
									const resource = await owner.automations.retrieve(automation.id)
									return resource.revision === automation.revision + 1 ? resource : undefined
								}, "the single saved revision")
								expect(saved).toMatchObject(savedGraph)
								expect(saved.initial_events).toEqual([
									{ type: "user.message", content: [{ type: "text", text: draft }] },
								])
								await until(
									() => evaluate<boolean>(`document.querySelector('#workflow-prompt') === null`),
									"the editor closes after saving",
								)
								await until(settings, "the Automation settings action after saving")
								const receipt = await owner.automations.run(automation.id)
								await until(async () => {
									const run = await owner.automationRuns.retrieve(receipt.id)
									return run.status === "succeeded"
								}, "the completed inventory run")
								await click("Refresh runs")
								await click("Edit workflow")
								expect(await until(prompt, "the saved Workflow editor")).toBe(draft)
								expect(await settings()).toBe(false)
								const nextDraft = "Check the inventory again."
								await fill("#workflow-prompt", nextDraft)
								await until(
									() =>
										evaluate<boolean>(`(() => {
									const filter = document.querySelector('select[aria-label="Run status"]')
									if (!filter?.querySelector('option[value="failed"]')) return false
									filter.value = 'failed'
									filter.dispatchEvent(new Event('change', { bubbles: true }))
									return true
								})()`),
									"the Run status filter",
								)
								await until(
									() =>
										evaluate<boolean>(
											`location.search === '?runs=failed' && document.querySelector('[aria-label="Runs"]')?.textContent.includes('No runs match this status')`,
										),
									"the filtered history on the editing page",
								)
								await evaluate("history.back()")
								await until(
									() =>
										evaluate<boolean>(
											`location.search === '' && document.querySelector('#workflow-prompt')?.value === ${JSON.stringify(nextDraft)} && !document.querySelector('dialog:modal')`,
										),
									"the exact draft after changing the filter and going back",
								)
								await click("Cancel")
								await click("Discard changes")
								await until(settings, "the Automation settings action after closing")
								await evaluate("history.back()")
								await at("/automations")
							}),
						)
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome).each(["committed", "conflicting", "prompt-only"] as const)(
	"keeps the exact Workflow draft through sign-in when the saved revision is %s",
	{ timeout: 60_000, tags: ["acceptance"] },
	async (outcome) => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const agent = await owner.agents.create(
							{ name: "Recovery reviewer", model: "fixture" },
							{ idempotencyKey: "workflow-recovery-agent" },
						)
						const environment = await owner.environments.create(
							{ name: "Recovery workspace" },
							{ idempotencyKey: "workflow-recovery-environment" },
						)
						const automation = await owner.automations.create(
							{
								name: "Dispatch the review",
								agent: agent.id,
								environment_id: environment.id,
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: "Original request" }] },
								],
							},
							{ idempotencyKey: "workflow-recovery-automation" },
						)
						const path = `/automations/${automation.id}`
						const held = Promise.withResolvers<void>()
						const writes: Array<{ readonly status: number; readonly body: unknown }> = []
						const forward: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (request.method !== "POST" || new URL(request.url).pathname !== `/v1${path}`) {
								return apiFetch(request)
							}
							const body: unknown = await request.clone().json()
							if (outcome !== "committed" && writes.length === 0) {
								writes.push({ status: 401, body })
								await held.promise
								return new Response(null, { status: 401 })
							}
							const response = await apiFetch(request)
							writes.push({ status: response.status, body })
							if (writes.length === 1 && response.ok) {
								await held.promise
								await response.body?.cancel()
								return new Response(null, { status: 401 })
							}
							return response
						}
						const yaml = [
							"start: done",
							"nodes:",
							"  done:",
							"    type: end",
							"    result: Review approved",
							"",
						].join("\n")
						const prompt = "Keep this starting message through sign-in."
						try {
							await withDashboard(forward, (origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
							if (button.disabled || !button.getClientRects().length || button.textContent.trim() !== ${JSON.stringify(label)}) return false
							button.click()
							return true
						})`),
											label,
										)
									const fill = async (id: string, value: string) => {
										await until(
											() =>
												evaluate<boolean>(`(() => {
								const field = document.getElementById(${JSON.stringify(id)})
								if (!field || field.disabled) return false
								field.focus(); field.select()
								return document.activeElement === field
							})()`),
											id,
										)
										await send("Input.insertText", { text: value })
									}
									await send("Page.navigate", { url: origin + path })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await click("Edit workflow")
									await click("Edit workflow YAML")
									const draftYaml =
										outcome === "prompt-only"
											? await until(
													() =>
														evaluate<string | undefined>(
															'document.getElementById("workflow-yaml")?.value',
														),
													"the starting Workflow YAML to render",
												)
											: yaml
									if (outcome !== "prompt-only") {
										await fill("workflow-yaml", draftYaml)
									}
									await fill("workflow-prompt", prompt)
									await click("Save workflow")
									await until(async () => writes.length === 1, "the first Workflow save request")
									if (outcome !== "committed") {
										await owner.automations.update(automation.id, {
											revision: automation.revision,
											start: "changed",
											nodes: { changed: { type: "end", result: "Another editor's result" } },
										})
									}
									const committed = await until(async () => {
										const saved = await owner.automations.retrieve(automation.id)
										return saved.revision > automation.revision ? saved : undefined
									}, "the saved Workflow revision")
									expect(committed).toMatchObject(
										outcome === "committed"
											? {
													start: "done",
													nodes: { done: { type: "end", result: "Review approved" } },
													initial_events: [
														{ type: "user.message", content: [{ type: "text", text: prompt }] },
													],
												}
											: {
													start: "changed",
													nodes: { changed: { type: "end", result: "Another editor's result" } },
												},
									)
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out", { method: "POST" }).then(reply => reply.status)',
										),
									).toBe(204)
									held.resolve()
									const signInLink = 'main a[href="/sign-in"][target="_blank"]'
									await until(
										() =>
											evaluate<boolean>(`!!document.querySelector(${JSON.stringify(signInLink)})`),
										"the Workflow recovery sign-in link",
										6000,
									)
									expect(await evaluate('document.getElementById("workflow-yaml")?.value')).toBe(
										draftYaml,
									)
									expect(await evaluate('document.getElementById("workflow-prompt")?.value')).toBe(
										prompt,
									)
									const signInUrl = await evaluate<string>(
										`document.querySelector(${JSON.stringify(signInLink)}).href`,
									)
									const signIn = await browser.openTab(signInUrl)
									await signIn.send("Page.bringToFront")
									await enterDashboardKey(signIn, TEST_API_KEY)
									await signIn.evaluate("document.querySelector('button[type=\"submit\"]').click()")
									await until(
										async () =>
											(await evaluate<number>(
												'fetch("/auth/session").then(reply => reply.status)',
											)) === 204,
										"renewed session in the editor tab",
									)
									await send("Page.bringToFront")
									expect(writes).toHaveLength(1)
									if (outcome === "committed") {
										await fill("workflow-yaml", "start: [")
										await click("Retry save")
										await until(
											() =>
												evaluate<boolean>(
													`[...document.querySelectorAll('main [role="alert"]')].some(alert => alert.textContent.includes("Flow sequence in block collection"))`,
												),
											"the invalid YAML error during save recovery",
											6000,
										)
										expect(writes).toHaveLength(1)
										await fill("workflow-yaml", yaml)
									}
									await click("Retry save")
									await until(
										async () => writes.length === 2,
										"the same Workflow revision to be retried",
									)
									expect(writes[1]).toEqual({ status: 409, body: writes[0]?.body })
									expect(await owner.automations.retrieve(automation.id)).toEqual(committed)
									if (outcome === "committed") {
										await until(
											() => evaluate<boolean>('!document.getElementById("workflow-yaml")'),
											"the original save to be confirmed",
										)
										expect(writes[0]?.status).toBeLessThan(300)
										expect(writes).toHaveLength(2)
										return
									}
									const review = (result: string) =>
										until(
											() =>
												evaluate<boolean>(
													`(() => {
											const saved = document.querySelector('main [aria-label="Saved workflow revision"]')
											if (!saved?.textContent.includes(${JSON.stringify(result)})) return false
											if (!saved.open) saved.querySelector("summary").click()
											return saved.querySelector("pre").getClientRects().length > 0
											})()`,
												),
											"the exact saved workflow for review",
											6000,
										)
									await review("Another editor's result")
									expect(await evaluate('document.getElementById("workflow-yaml")?.value')).toBe(
										draftYaml,
									)
									expect(await evaluate('document.getElementById("workflow-prompt")?.value')).toBe(
										prompt,
									)
									expect(writes).toHaveLength(2)
									await owner.automations.update(automation.id, {
										revision: committed.revision,
										name: "Keep the newer title",
										start: "newer",
										nodes: { newer: { type: "end", result: "The newest result" } },
									})
									const newest = await until(async () => {
										const saved = await owner.automations.retrieve(automation.id)
										return saved.revision > committed.revision ? saved : undefined
									}, "the newest independent revision")
									await click(`Save my edits to revision ${committed.revision}`)
									await review("The newest result")
									expect(writes[2]).toMatchObject({
										status: 409,
										body: { revision: committed.revision },
									})
									expect(await owner.automations.retrieve(automation.id)).toEqual(newest)
									await click(`Save my edits to revision ${newest.revision}`)
									await until(
										() => evaluate<boolean>('!document.getElementById("workflow-yaml")'),
										"the reviewed edit to be saved",
									)
									expect(writes).toHaveLength(4)
									expect(writes[3]?.status).toBeLessThan(300)
									expect(writes[3]?.body).toMatchObject({ revision: newest.revision })
									if (outcome === "prompt-only") {
										expect(writes[3]?.body).not.toHaveProperty("start")
										expect(writes[3]?.body).not.toHaveProperty("nodes")
									}
									expect(await owner.automations.retrieve(automation.id)).toMatchObject({
										revision: newest.revision + 1,
										name: "Keep the newer title",
										...(outcome === "prompt-only"
											? { start: newest.start, nodes: newest.nodes }
											: {
													start: "done",
													nodes: { done: { type: "end", result: "Review approved" } },
												}),
										initial_events: [
											{ type: "user.message", content: [{ type: "text", text: prompt }] },
										],
									})
								}),
							)
						} finally {
							held.resolve()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"previews a downstream step in Chrome with an earlier step's sample output",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const automation = await owner.automations.create({
							name: "Preview receiving receipts",
							start: "send_receipt",
							nodes: {
								send_receipt: {
									type: "http",
									method: "POST",
									url: "https://example.com/receipts",
									then: { out: "finish", error: null },
								},
								finish: { type: "end", result: "Received {{nodes.send_receipt.output.reference}}" },
							},
						})
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill } = connectionControls(browser)
								await send("Page.navigate", { url: `${origin}/automations` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openDashboardLink(evaluate, `/automations/${automation.id}`)
								await click("Edit workflow")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const card = document.querySelector('button[title="finish"][aria-pressed]');
										if (card) { card.click(); return true; }
										[...document.querySelectorAll('button')].find(button => button.textContent.trim() === "Show map")?.click();
										return false;
									})()`),
									"the selected result step",
								)
								await fill(
									"#workflow-step-samples",
									JSON.stringify({ send_receipt: { output: { reference: "inventory test" } } }),
								)
								await click("Preview selected step")
								const result = await until(async () => {
									const content = await evaluate<string | undefined>(
										`document.querySelector('section[aria-label="Preview result"]')?.textContent`,
									)
									return content?.includes("Received inventory test") ? content : undefined
								}, "the resolved sample result")
								expect(result).toContain("finish")
								expect(result).not.toContain("send_receipt")
								expect((await owner.automations.runs.list(automation.id)).data).toEqual([])
							}),
						)
					})
				}).pipe(Effect.provideService(IsSupportedAgentModel, () => true)),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"publishes a saved Workflow draft only when the operator asks",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const automation = await owner.automations.create({
							name: "Inventory workflow",
							start: "done",
							nodes: { done: { type: "end", result: "Original inventory" } },
						})
						const runAndRead = async (number: number) => {
							await owner.automations.run(automation.id)
							return until(async () => {
								const runs = await owner.automations.runs.list(automation.id)
								return runs.data.find(({ run, status }) => run === number && status === "succeeded")
							}, `run ${number} to succeed`)
						}
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill } = connectionControls(browser)
								await send("Page.navigate", { url: `${origin}/automations` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await openDashboardLink(evaluate, `/automations/${automation.id}`)
								await click("Draft workflow")
								await click("Create draft")
								await click("Edit workflow YAML")
								await fill(
									"#workflow-yaml",
									JSON.stringify({
										start: "done",
										nodes: { done: { type: "end", result: "Updated inventory" } },
									}),
								)
								await click("Save draft")
								await until(
									() =>
										evaluate<boolean>(
											"document.body.textContent.includes('Draft based on version 1.')",
										),
									"the saved draft",
								)
								expect(await owner.automations.retrieveDraft(automation.id)).toMatchObject({
									revision: 1,
									draft: {
										status: "saved",
										base_revision: 1,
										definition: { nodes: { done: { type: "end", result: "Updated inventory" } } },
									},
								})
								expect(await owner.automations.retrieve(automation.id)).toMatchObject({
									revision: 1,
								})
								expect(await runAndRead(1)).toMatchObject({
									result: "Original inventory",
									session_id: null,
								})
								await click("Publish draft")
								await until(
									() =>
										evaluate<boolean>("document.body.textContent.includes('Published version 2.')"),
									"the publication receipt",
								)
								expect(await owner.automations.retrieveDraft(automation.id)).toMatchObject({
									revision: 2,
									draft: { status: "empty" },
								})
								expect(await runAndRead(2)).toMatchObject({
									result: "Updated inventory",
									session_id: null,
								})
							}),
						)
					})
				}).pipe(Effect.provideService(IsSupportedAgentModel, () => true)),
			),
		)
	},
)
