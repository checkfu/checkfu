import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it, vi } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"drafts both schedule types before setup and saves the expected firing times",
	{ timeout: 75_000, tags: ["acceptance", "browser-automation-preview"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify the schedule in Chrome")
		const now = Date.parse("2027-03-12T12:00:00Z")
		const newYork = [
			"2027-03-12T14:00:00.000Z",
			"2027-03-13T14:00:00.000Z",
			"2027-03-14T13:00:00.000Z",
			"2027-03-15T13:00:00.000Z",
			"2027-03-16T13:00:00.000Z",
		]
		const phoenix = newYork.map((at) => at.replace(/T1[34]:/u, "T16:"))
		const clock = vi.spyOn(Date, "now").mockReturnValue(now)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { apiFetch, apiRequests } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, () => true),
					)
					yield* Effect.promise(async () => {
						const client = new Checkfu({
							baseUrl: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const writes = () =>
							apiRequests.filter(
								(request) =>
									request.method === "POST" && new URL(request.url).pathname === "/v1/automations",
							)
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								await send("Page.addScriptToEvaluateOnNewDocument", {
									source: `Date.now = () => ${now}`,
								})
								await send("Emulation.setLocaleOverride", { locale: "en-US" })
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
								const fill = async (label: string, text: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const field = Array.from(document.querySelectorAll("label"))
													.find(label => label.textContent.trim() === ${JSON.stringify(label)})?.control
												if (!field || field.disabled) return false
												field.focus()
												field.select()
												return true
											})()`),
										label,
									)
									if (text === "") {
										await send("Input.dispatchKeyEvent", {
											type: "keyDown",
											key: "Backspace",
											code: "Backspace",
											windowsVirtualKeyCode: 8,
										})
									} else {
										await send("Input.insertText", { text })
									}
								}
								const preview = () =>
									evaluate<Array<{ at: string; label: string }>>(
										`Array.from(document.querySelectorAll('[aria-label="Next scheduled times"] time'),
											time => ({ at: time.dateTime, label: time.textContent }))`,
									)
								const upcoming = async (expected: ReadonlyArray<string>) => {
									const rows = await until(async () => {
										const times = await preview()
										return times[0]?.at === expected[0] ? times : undefined
									}, "the next local firing times")
									expect(rows.map(({ at }) => at)).toEqual(expected)
									expect(rows.every(({ label }) => label.includes("9:00"))).toBe(true)
									return rows.map(({ at }) => at)
								}

								const savedAutomation = async () => {
									const id = await until(
										() =>
											evaluate<string | undefined>(
												String.raw`location.pathname.match(/^\/automations\/(auto_[^/]+)$/u)?.[1]`,
											),
										"the newly saved automation",
									)
									return client.automations.retrieve(id)
								}

								await send("Page.navigate", { url: origin + "/automations/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`["/agents/new", "/environments/new"].every(path =>
										document.querySelector('a[href="' + path + '"][target="_blank"]') !== null)`),
									"both setup links to open alongside the automation draft",
								)
								await fill("Name", "Daily reading list")
								await fill("Message", "Review the reading list.")
								await fill("Schedule", "0 9 * * *")
								await fill("Timezone", "America/Phoenix")
								await upcoming(phoenix)
								await fill("Timezone", "Not/AZone")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('[aria-label="Next scheduled times"]')
											?.textContent.includes("Check the schedule and timezone") === true`),
									"the invalid zone to clear the earlier preview",
								)
								expect(await preview()).toEqual([])
								await fill("Timezone", " America/New_York ")
								await upcoming(newYork)
								expect((await preview()).every(({ label }) => !label.includes("9:00:00"))).toBe(
									true,
								)
								expect(
									await evaluate<boolean>(
										'document.body.innerText.includes("To set seconds, add one value at the start")',
									),
								).toBe(true)
								await fill("Schedule", "30 0 9 * * *")
								const shown = await upcoming(
									newYork.map((at) => at.replace(":00.000Z", ":30.000Z")),
								)
								expect((await preview()).every(({ label }) => label.includes("9:00:30"))).toBe(true)
								const onceAt = "2027-03-18T14:25:00.000Z"
								await fill("Run once at", onceAt)
								await until(async () => {
									const rows = await preview()
									return rows.length === 1 && rows[0]?.at === onceAt
								}, "one firing while drafting a one-time automation")
								expect(
									await evaluate<boolean>(
										'document.querySelector("#automation-expression, #automation-timezone") === null',
									),
								).toBe(true)
								await fill("Run once at", "")
								await upcoming(shown)
								expect(
									await evaluate<boolean>(
										`Array.from(document.querySelectorAll("button")).some(button =>
										button.textContent.trim() === "Create automation" && button.disabled)`,
									),
								).toBe(true)
								expect(writes()).toHaveLength(0)
								const agent = await client.waitForPending(
									await client.agents.create({ name: "Reading list helper", model: "fixture" }),
								)
								const environment = await client.waitForPending(
									await client.environments.create({ name: "Reading list workspace" }),
								)
								await click("Refresh choices")
								await click("Create automation")
								const saved = await savedAutomation()
								expect(saved).toMatchObject({
									name: "Daily reading list",
									agent: { id: agent.id, version: agent.version },
									environment_id: environment.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Review the reading list." }],
										},
									],
								})
								expect(saved.schedule).toEqual({
									type: "cron",
									expression: "30 0 9 * * *",
									timezone: "America/New_York",
								})
								expect(saved.upcoming_runs_at).toEqual(shown)
								await until(
									() =>
										evaluate<boolean>(
											'[...document.querySelectorAll("dd li")].filter(item => item.textContent.includes("9:00:30")).length === 5',
										),
									"the saved upcoming runs show their seconds",
								)
								expect(writes()).toHaveLength(1)

								await send("Page.navigate", { url: origin + "/automations/new" })
								await fill("Name", "One-time reading list")
								await fill("Message", "Review the reading list once.")
								await fill("Run once at", onceAt)
								await click("Create automation")
								expect(await savedAutomation()).toMatchObject({
									name: "One-time reading list",
									schedule: { type: "once", at: onceAt },
									upcoming_runs_at: [onceAt],
								})
								expect(writes()).toHaveLength(2)
							}),
						)
					})
				}).pipe(Effect.scoped),
			)
		} finally {
			clock.mockRestore()
		}
	},
)
