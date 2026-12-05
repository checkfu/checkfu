import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome).each(["committed", "conflicting", "prompt-only"] as const)(
	"keeps the exact Workflow draft through sign-in when the saved revision is %s",
	{ timeout: 60_000, tags: ["acceptance", "browser-workflow-save-recovery"] },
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
							baseUrl: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const agent = await owner.waitForPending(
							await owner.agents.create(
								{ name: "Recovery reviewer", model: "fixture" },
								{ idempotencyKey: "workflow-recovery-agent" },
							),
						)
						const environment = await owner.waitForPending(
							await owner.environments.create(
								{ name: "Recovery workspace" },
								{ idempotencyKey: "workflow-recovery-environment" },
							),
						)
						const automation = await owner.waitForPending(
							await owner.automations.create(
								{
									name: "Dispatch the review",
									agent: agent.id,
									environment_id: environment.id,
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: "Original request" }] },
									],
								},
								{ idempotencyKey: "workflow-recovery-automation" },
							),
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
