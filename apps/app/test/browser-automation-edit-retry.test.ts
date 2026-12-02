import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"recovers a saved automation edit and still asks before overwriting a conflicting edit",
	{ timeout: 60_000, tags: ["acceptance", "browser-automation-edit-retry"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify automation edits in Chrome")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await owner.waitForPending(
							await owner.agents.create({ name: "Reading list helper", model: "gpt-4o-mini" }),
						)
						const environment = await owner.waitForPending(
							await owner.environments.create({ name: "Reading list workspace" }),
						)
						const automation = await owner.waitForPending(
							await owner.automations.create(
								{
									name: "Daily reading review",
									agent: { type: "agent", id: agent.id, version: agent.version },
									environment_id: environment.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Review the reading list." }],
										},
									],
									schedule: { type: "cron", expression: "0 9 * * 1-5", timezone: "UTC" },
								},
								{ idempotencyKey: "reading-list-automation" },
							),
						)
						const writes: Array<number> = []
						const releaseFirstSave = Promise.withResolvers<void>()
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const response = await apiFetch(request)
							if (
								request.method === "POST" &&
								new URL(request.url).pathname === `/v1/automations/${automation.id}`
							) {
								writes.push(response.status)
								if (writes.length === 1 && response.ok) {
									await releaseFirstSave.promise
									await response.body?.cancel()
									return Response.json(
										{ error: { type: "service_unavailable", message: "The save reply was lost." } },
										{ status: 503 },
									)
								}
							}
							return response
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
											if (button.disabled || button.getClientRects().length === 0 || button.textContent.trim() !== ${JSON.stringify(label)}) return false
											button.click()
											return true
										})`),
										label,
									)
								const name = `[...document.querySelectorAll("label")].find(label => label.textContent.trim() === "Name")?.control`
								const rename = async (value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const field = ${name}
											if (!field || field.disabled) return false
											field.focus()
											field.select()
											return document.activeElement === field
										})()`),
										"the automation name field",
									)
									await send("Input.insertText", { text: value })
								}
								const contains = (text: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main")?.innerText.includes(${JSON.stringify(text)})`,
											),
										text,
									)
								const savedTitle = (text: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector("main h1")?.textContent === ${JSON.stringify(text)} && !(${name})`,
											),
										"the saved automation " + text,
									)
								await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit")
								const desired = "Weekly reading review"
								await rename(desired)
								try {
									await click("Save")
									await until(
										() => Promise.resolve(writes.length === 1),
										"the automation change to reach the server",
									)
									expect(
										await evaluate(`(() => {
											const field = ${name}
											const form = field?.form
											const buttons = [...(form?.querySelectorAll("button") ?? [])]
											const save = buttons.find(button => button.textContent.trim() === "Save")
											const status = save?.parentElement?.querySelector('[role="status"]')
											return {
												draft: field?.value,
												status: status?.getClientRects().length ? status.innerText : null,
												saveDisabled: save?.matches(":disabled"),
												cancelDisabled: buttons.find(button => button.textContent.trim() === "Cancel")?.matches(":disabled"),
											}
										})()`),
									).toEqual({
										draft: desired,
										status: "Saving…",
										saveDisabled: true,
										cancelDisabled: true,
									})
								} finally {
									releaseFirstSave.resolve()
								}
								await contains("The save reply was lost.")
								expect(await evaluate(`${name}?.value`)).toBe(desired)
								await expect
									.poll(async () => (await owner.automations.retrieve(automation.id)).revision)
									.toBe(automation.revision + 1)
								const committed = await owner.automations.retrieve(automation.id)
								expect(committed).toMatchObject({
									name: desired,
									revision: automation.revision + 1,
								})
								await click("Save")
								await savedTitle(desired)
								expect(writes).toHaveLength(2)
								expect(writes.at(-1)).toBe(409)
								expect(await owner.automations.retrieve(automation.id)).toEqual(committed)

								await click("Edit")
								const final = "Friday reading review"
								await rename(final)
								const other = await owner.waitForPending(
									await owner.automations.update(automation.id, {
										revision: committed.revision,
										name: "Reading notes from another editor",
										description: "Save the current reading notes.",
									}),
								)
								await click("Save")
								await contains("These fields changed while you were editing")
								await contains(other.name)
								expect(await owner.automations.retrieve(automation.id)).toEqual(other)
								await click("Save my edits")
								await savedTitle(final)
								const saved = await owner.automations.retrieve(automation.id)
								expect(saved).toEqual({
									...other,
									name: final,
									revision: other.revision + 1,
									updated_at: saved.updated_at,
								})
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
