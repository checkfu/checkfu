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

it.skipIf(!required && !chrome).each(["committed", "conflicting"] as const)(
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
							if (outcome === "conflicting" && writes.length === 0) {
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
									await fill("workflow-yaml", yaml)
									await fill("workflow-prompt", prompt)
									await click("Save workflow")
									await until(async () => writes.length === 1, "the first Workflow save request")
									if (outcome === "conflicting") {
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
										yaml,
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
									if (outcome === "committed") {
										await until(
											() => evaluate<boolean>('!document.getElementById("workflow-yaml")'),
											"the original save to be confirmed",
										)
										expect(writes[0]?.status).toBeLessThan(300)
									} else {
										await until(
											() =>
												evaluate<boolean>(
													"Array.from(document.querySelectorAll('main button')).some(button => !button.disabled && button.textContent.trim() === 'Retry save')",
												),
											"the conflicting Workflow draft to stay editable",
										)
										expect(await evaluate('document.getElementById("workflow-yaml")?.value')).toBe(
											yaml,
										)
										expect(
											await evaluate('document.getElementById("workflow-prompt")?.value'),
										).toBe(prompt)
									}
									expect(writes).toHaveLength(2)
									expect(writes[1]).toEqual({ status: 409, body: writes[0]?.body })
									expect(await owner.automations.retrieve(automation.id)).toEqual(committed)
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
