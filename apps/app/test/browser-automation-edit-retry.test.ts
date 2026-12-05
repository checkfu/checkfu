import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const enterRecoveryKey = async (
	{ evaluate, send }: Parameters<typeof enterDashboardKey>[0],
	key: string,
) => {
	await until(
		() =>
			evaluate<boolean>(`(() => {
				const field = document.querySelector('#automation-recovery-key')
				if (!field || document.activeElement !== field) return false
				field.select()
				return true
			})()`),
		"the focused API key in the Automation editor",
	)
	await send("Input.insertText", { text: key })
}

it.skipIf(!required && !chrome)(
	"recovers a saved automation edit through sign-in and still asks before overwriting a conflicting edit",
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
						let creates = 0
						let rejectNextReceipt = false
						let requireReceiptSignIn = false
						let rejectedReceiptReads = 0
						const releaseFirstSave = Promise.withResolvers<void>()
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const path = new URL(request.url).pathname
							if (request.method === "POST" && path === "/v1/automations") {
								creates += 1
							}
							if (
								requireReceiptSignIn &&
								request.method === "GET" &&
								path === `/v1/automations/${automation.id}`
							) {
								rejectedReceiptReads += 1
								return new Response(null, { status: 401 })
							}
							const response = await apiFetch(request)
							if (request.method === "POST" && path === `/v1/automations/${automation.id}`) {
								writes.push(response.status)
								if (rejectNextReceipt && response.ok) {
									rejectNextReceipt = false
									requireReceiptSignIn = true
									const { id, type, revision } = (await response.json()) as {
										id: string
										type: string
										revision: number
									}
									return Response.json({ id, type, revision, pending: true }, { status: 202 })
								}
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
								const signOut = async () => {
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out",{method:"POST"}).then(reply => reply.status)',
										),
									).toBe(204)
								}
								const renewSignIn = async (draft: string, before: number) => {
									await contains("Your edits are still here.")
									expect(await evaluate("location.pathname")).toBe("/automations/" + automation.id)
									expect(await evaluate(`${name}?.value`)).toBe(draft)
									await enterRecoveryKey(browser, "rejected-dashboard-test-key")
									await click("Sign in")
									await contains("That key was not accepted.")
									expect(writes).toHaveLength(before)
									await enterRecoveryKey(browser, TEST_API_KEY)
									await click("Sign in")
									await until(
										async () =>
											(await evaluate<number>(
												'fetch("/auth/session").then(reply => reply.status)',
											)) === 204,
										"renewed access in the Automation editor",
									)
									await until(
										() => evaluate<boolean>('document.activeElement?.textContent === "Retry save"'),
										"focus on Retry save after sign-in",
									)
									expect(await evaluate("location.pathname")).toBe("/automations/" + automation.id)
									expect(writes).toHaveLength(before)
									expect(await evaluate(`${name}?.value`)).toBe(draft)
									await click("Retry save")
								}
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
								await signOut()
								await click("Save")
								await renewSignIn(desired, 1)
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
								const beforeConfirmation = writes.length
								await rename("")
								await click("Save my edits")
								expect(await evaluate(`${name}?.validity.valueMissing`)).toBe(true)
								expect(await owner.automations.retrieve(automation.id)).toEqual(other)
								expect(writes).toHaveLength(beforeConfirmation)
								await rename(final)
								await evaluate(`(() => {
									const form = ${name}.form
									form.addEventListener("submit", () => { form.dataset.submitted = "yes" }, { once: true })
								})()`)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									text: "\r",
									key: "Enter",
									code: "Enter",
									windowsVirtualKeyCode: 13,
								})
								await send("Input.dispatchKeyEvent", {
									type: "keyUp",
									key: "Enter",
									code: "Enter",
									windowsVirtualKeyCode: 13,
								})
								expect(await evaluate(`${name}?.form?.dataset.submitted ?? null`)).toBeNull()
								expect(writes).toHaveLength(beforeConfirmation)
								await signOut()
								await click("Save my edits")
								await renewSignIn(final, beforeConfirmation)
								await savedTitle(final)
								expect(creates).toBe(0)
								expect(writes).toHaveLength(beforeConfirmation + 1)
								expect((await owner.automations.list()).data.map(({ id }) => id)).toEqual([
									automation.id,
								])
								const saved = await owner.automations.retrieve(automation.id)
								expect(saved).toEqual({
									...other,
									name: final,
									revision: other.revision + 1,
									updated_at: saved.updated_at,
								})

								await click("Edit")
								await rename("Unsaved reading review")
								await signOut()
								await click("Save")
								await contains("Your edits are still here.")
								await click("Close editor")
								await until(
									() => evaluate<boolean>(`!(${name})`),
									"the editor to close without a save",
								)
								expect(writes).toHaveLength(beforeConfirmation + 1)
								expect(await owner.automations.retrieve(automation.id)).toEqual(saved)

								await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Edit")
								const accepted = "Monthly reading review"
								await rename(accepted)
								const beforeAcceptedSave = writes.length
								rejectNextReceipt = true
								await click("Save")
								await contains("Your change was accepted. Sign in to check it.")
								expect(rejectedReceiptReads).toBeGreaterThan(0)
								const acceptedSave = await owner.automations.retrieve(automation.id)
								expect(acceptedSave).toMatchObject({ name: accepted, revision: saved.revision + 1 })
								expect(writes).toHaveLength(beforeAcceptedSave + 1)
								requireReceiptSignIn = false
								await enterRecoveryKey(browser, TEST_API_KEY)
								await click("Sign in")
								await savedTitle(accepted)
								expect(await owner.automations.retrieve(automation.id)).toEqual(acceptedSave)
								expect(writes).toHaveLength(beforeAcceptedSave + 1)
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

it.skipIf(!required && !chrome).for([
	{ mode: "scheduled", scheduled: true },
	{ mode: "on-demand", scheduled: false },
])(
	"recovers the original $mode Automation in the same Chrome tab",
	{ timeout: 60_000, tags: ["acceptance", "browser-automation-create-recovery"] },
	({ mode, scheduled }, { task }) => {
		Object.assign(task.meta, { contractClause: mode })
		assert.ok(chrome, "Set CHROME_PATH to verify Automation recovery in Chrome")
		return Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						baseUrl: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const name = "Reading list review"
						const message = "Review the unpublished reading notes."
						const agent = await owner.waitForPending(
							await owner.agents.create({ name: "Reading list helper", model: "gpt-4o-mini" }),
						)
						const environment = await owner.waitForPending(
							await owner.environments.create({ name: "Reading workspace" }),
						)
						const writes: Array<{ key: string | null; body: unknown }> = []
						const replacementChoices = new Map<string, unknown>()
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const path = new URL(request.url).pathname
							const replacement = replacementChoices.get(path)
							if (request.method === "GET" && replacement !== undefined) {
								return Response.json({ data: [replacement], next_page: null })
							}
							if (request.method !== "POST" || path !== "/v1/automations") {
								return apiFetch(request)
							}
							writes.push({
								key: request.headers.get("idempotency-key"),
								body: await request.clone().json(),
							})
							if (writes.length === 2) {
								return new Response(null, { status: 401 })
							}
							const response = await apiFetch(request)
							if (writes.length === 1) {
								expect(response.ok).toBe(true)
								await response.body?.cancel()
								replacementChoices.set(
									"/v1/agents",
									await owner.waitForPending(
										await owner.agents.create({
											name: "Replacement reviewer",
											model: agent.model.id,
										}),
									),
								)
								replacementChoices.set(
									"/v1/environments",
									await owner.waitForPending(
										await owner.environments.create({ name: "Replacement workspace" }),
									),
								)
								return Response.json(
									{
										error: { type: "service_unavailable", message: "The creation reply was lost." },
									},
									{ status: 503 },
								)
							}
							return response
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`Array.from(document.querySelectorAll("button")).some(button => {
											if (button.matches(":disabled") || button.getClientRects().length === 0 || button.textContent.trim() !== ${JSON.stringify(label)}) return false
											button.click()
											return true
										})`),
										label,
									)
								const field = (label: string) =>
									`Array.from(document.querySelectorAll("label")).find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control`
								const fill = async (label: string, value: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const field = ${field(label)}
											if (!field || field.matches(":disabled")) return false
											field.focus()
											field.select()
											return document.activeElement === field
										})()`),
										label,
									)
									await send("Input.insertText", { text: value })
								}
								await send("Page.navigate", { url: origin + "/automations/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await fill("Name", name)
								await fill("Message", message)
								if (scheduled) {
									await click("On a schedule")
									await fill("Schedule", "0 9 * * 1-5")
									expect(
										await evaluate<number>(
											'fetch("/auth/sign-out",{method:"POST"}).then(reply => reply.status)',
										),
									).toBe(204)
									await click("Create automation")
									await enterRecoveryKey(browser, TEST_API_KEY)
									await click("Sign in")
									expect(await evaluate("location.pathname")).toBe("/automations/new")
									expect(await evaluate(`${field("Message")}?.value`)).toBe(message)
									expect(writes).toEqual([])
									await click("Retry creation")
								} else {
									await click("Create automation")
								}
								await until(
									() =>
										evaluate<boolean>(
											`Array.from(document.querySelectorAll('main [role="alert"]'))
												.some(alert => alert.textContent.includes("The creation reply was lost."))`,
										),
									"the unconfirmed creation",
								)
								await until(
									() =>
										evaluate<boolean>(`Array.from(${field("Agent")}?.options ?? []).some(option => option.textContent.includes("Replacement reviewer")) &&
											Array.from(${field("Environment")}?.options ?? []).some(option => option.textContent.includes("Replacement workspace"))`),
									"the refreshed workspace selections",
								)
								expect(await evaluate(`${field("Agent")}?.value`)).toBe(agent.id)
								expect(await evaluate(`${field("Environment")}?.value`)).toBe(environment.id)
								const [created] = (await owner.automations.list()).data
								assert.ok(created)
								expect(created).toMatchObject({
									name,
									agent: { id: agent.id, version: agent.version },
									environment_id: environment.id,
									schedule: scheduled ? { type: "cron", expression: "0 9 * * 1-5" } : null,
								})
								await click("Create automation")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('#automation-recovery-key') === document.activeElement`,
										),
									"the focused sign-in field on the original draft",
								)
								expect(await evaluate("location.pathname")).toBe("/automations/new")
								expect(await evaluate(`${field("Message")}?.value`)).toBe(message)
								expect(
									await evaluate<number>(
										'fetch("/auth/sign-out",{method:"POST"}).then(reply => reply.status)',
									),
								).toBe(204)
								const changed = await owner.waitForPending(
									await owner.agents.update(agent.id, {
										version: agent.version,
										name: "Updated reviewer",
									}),
								)
								expect(changed.version).toBeGreaterThan(agent.version)
								await enterRecoveryKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									async () =>
										(await evaluate<number>(
											'fetch("/auth/session").then(reply => reply.status)',
										)) === 204,
									"renewed access in the original tab",
								)
								expect(writes).toEqual([writes[0], writes[0]])
								expect(await evaluate("location.pathname")).toBe("/automations/new")
								expect(
									await evaluate<boolean>(`[sessionStorage, localStorage].some(storage =>
									Object.values(storage).some(value => value.includes(${JSON.stringify(writes[0]?.key)}) ||
										value.includes(${JSON.stringify(message)})))`),
								).toBe(false)
								await click("Retry creation")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify("/automations/" + created.id)}`,
										),
									"the original saved Automation",
								)
								expect(writes[0]?.key).toBeTruthy()
								expect(writes).toEqual([writes[0], writes[0], writes[0]])
								expect((await owner.automations.list()).data.map(({ id }) => id)).toEqual([
									created.id,
								])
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
