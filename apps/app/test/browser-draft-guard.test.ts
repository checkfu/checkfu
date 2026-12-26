import assert from "node:assert/strict"
import { setTimeout } from "node:timers/promises"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, openDashboardLink, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"follows a held navigation once a late save succeeds, and stays when it fails",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const environment = await owner.environments.create({ name: "Before" })
					let refuse = false
					const late: typeof fetch = async (input, init) => {
						const request = new Request(input, init)
						if (
							request.method === "POST" &&
							new URL(request.url).pathname.startsWith("/v1/environments")
						) {
							await setTimeout(1000)
							if (refuse) {
								return Response.json(
									{ error: { type: "invalid_request_error", message: "Refused late." } },
									{ status: 400 },
								)
							}
						}
						return apiFetch(request)
					}
					await withDashboard(late, (origin) =>
						withChrome(chrome, async (browser) => {
							const { send, evaluate } = browser
							const click = (label: string) =>
								until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('main button')].some(b => {
										if (b.disabled || b.getClientRects().length === 0 || b.textContent.trim() !== ${JSON.stringify(label)}) return false
										b.click(); return true })`),
									label,
								)
							const fill = async (id: string, text: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => { const f = document.getElementById(${JSON.stringify(id)});
										if (!f || f.disabled) return false; f.focus(); f.select(); return document.activeElement === f })()`),
									id,
								)
								await send("Input.insertText", { text })
							}
							const at = (path: string) =>
								until(
									() => evaluate<boolean>(`location.pathname === ${JSON.stringify(path)}`),
									path,
								)
							const asked = () =>
								evaluate<boolean>(
									`document.querySelector('dialog:modal')?.textContent.includes('Leave without saving?') === true`,
								)
							await send("Page.navigate", { url: `${origin}/agents` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("Sign in")
							await at("/agents")
							for (const form of ["create", "edit"] as const) {
								for (const leave of ["link", "back"] as const) {
									for (const outcome of ["saved", "refused"] as const) {
										const name = `${form} ${leave} ${outcome}`
										refuse = outcome === "refused"
										await openDashboardLink(evaluate, "/environments")
										await at("/environments")
										const start =
											form === "create" ? "/environments/new" : `/environments/${environment.id}`
										await openDashboardLink(evaluate, start)
										await at(start)
										if (form === "edit") {
											await click("Edit")
										}
										const field = form === "create" ? "environment-name" : "environment-edit-name"
										await fill(field, name)
										await click(form === "create" ? "Create environment" : "Save changes")
										const goal = leave === "link" ? "/agents" : "/environments"
										if (leave === "link") {
											await openDashboardLink(evaluate, "/agents")
										} else {
											await evaluate("history.back()")
										}
										await until(asked, `the question: ${name}`, 5000)
										expect(await evaluate<string>("location.pathname")).toBe(start)
										if (outcome === "saved") {
											await at(goal)
											await setTimeout(500)
											expect(await evaluate<string>("location.pathname")).toBe(goal)
										} else {
											await until(
												() =>
													evaluate<boolean>(
														`document.querySelector('main').innerText.includes('Refused late.')`,
													),
												"the error",
											)
											expect(await asked()).toBe(true)
											expect(
												await evaluate<string>(`document.getElementById("${field}").value`),
											).toBe(name)
											expect(await evaluate<string>("location.pathname")).toBe(start)
											await click("Discard and leave")
											await at(goal)
										}
										expect(await asked()).toBe(false)
									}
								}
							}
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
