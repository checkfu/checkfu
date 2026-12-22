import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it, vi } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"checks the only Environment before creating an Automation and retries without losing the draft",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const firstRead = Promise.withResolvers<void>()
					try {
						const agent = await owner.agents.create({
							name: "Reading assistant",
							model: "test-model",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const name = "Weekly notes"
						const task = "Summarize the reading notes."
						const problem = "Environment temporarily unavailable."
						let reads = 0
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (
								request.method === "GET" &&
								new URL(request.url).pathname === `/v1/environments/${environment.id}`
							) {
								reads += 1
								if (reads === 1) {
									await firstRead.promise
									return Response.json(
										{ error: { type: "service_unavailable_error", message: problem } },
										{ status: 503 },
									)
								}
							}
							return apiFetch(request)
						}
						const creates = () =>
							apiRequests.filter(
								({ method, url }) =>
									method === "POST" && new URL(url).pathname === "/v1/automations",
							)
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const { click, fill, text } = connectionControls(browser)
								const canCreate = () =>
									evaluate<boolean>(`[...document.querySelectorAll('main button')].some(
										button => button.textContent.trim() === 'Create automation' && !button.disabled)`)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await send("Page.navigate", { url: origin + "/automations/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await fill("#automation-name", name)
								await fill("#automation-message", task)
								await until(
									() =>
										evaluate(
											`document.querySelector('#workspace-environment')?.value === ${JSON.stringify(environment.id)}`,
										),
									"the only Environment to be selected",
								)
								await until(
									() => reads > 0 || canCreate(),
									"the Environment read or an enabled Create action",
								)
								expect(reads, "Verify the default before enabling Create").toBe(1)
								expect(
									await evaluate(
										"document.querySelector('#workspace-environment').getAttribute('aria-busy')",
									),
								).toBe("true")
								expect(await canCreate()).toBe(false)
								await text("Checking environment…")
								expect(
									await evaluate<number>("document.documentElement.scrollWidth"),
								).toBeLessThanOrEqual(390)
								firstRead.resolve()
								await text(problem)
								expect(await canCreate()).toBe(false)
								expect(creates()).toHaveLength(0)
								await click("Retry selected environment")
								await until(canCreate, "the verified Environment enables Create")
								expect(reads).toBe(2)
								await click("Create automation")
								const saved = await until(
									async () =>
										(await owner.automations.list()).data.find((row) => row.name === name),
									"the recovered Automation",
								)
								expect(creates()).toHaveLength(1)
								expect(await owner.automations.retrieve(saved.id)).toMatchObject({
									agent: { id: agent.id, version: agent.version },
									environment_id: environment.id,
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: task }] },
									],
								})
							}),
						)
					} finally {
						firstRead.resolve()
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"defaults to on demand, verifies workspace selection, and authors recurring and one-time schedules",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify the schedule in Chrome")
		const now = Date.parse("2027-03-12T12:00:00Z")
		const elapsed = new Date(now).toISOString()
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
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						const writes = () =>
							apiRequests.filter(
								(request) =>
									request.method === "POST" && new URL(request.url).pathname === "/v1/automations",
							)
						let runPath: string | undefined
						let runWrites = 0
						let historyReads = 0
						let paginateAgents = false
						let holdRevision: { id: string; version: number } | undefined
						let revisionRequested = false
						const releaseRevision = Promise.withResolvers<void>()
						const agentPages: Array<{
							cursor: string | null
							data: Array<{ id: string; version: number }>
						}> = []
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							const path = url.pathname
							if (
								holdRevision !== undefined &&
								path === `/v1/agents/${holdRevision.id}` &&
								url.searchParams.get("version") === String(holdRevision.version)
							) {
								revisionRequested = true
								await releaseRevision.promise
							}
							if (paginateAgents && request.method === "GET" && path === "/v1/agents") {
								url.searchParams.set("limit", "1")
								const response = await apiFetch(new Request(url, request))
								if (response.ok) {
									const { data } = (await response.clone().json()) as (typeof agentPages)[number]
									agentPages.push({ cursor: url.searchParams.get("page"), data })
								}
								return response
							}
							const response = await apiFetch(request)
							if (request.method === "POST" && path.endsWith("/run") && response.ok) {
								runWrites++
								runPath = path + "s"
							}
							if (
								request.method === "GET" &&
								path === runPath &&
								!new URL(request.url).searchParams.has("status") &&
								response.ok
							) {
								historyReads++
								if (historyReads === 1) {
									await response.body?.cancel()
									return Response.json({ data: [], next_page: null })
								}
								if (historyReads === 2) {
									await response.body?.cancel()
									const automation = path.slice("/v1/automations/".length, -"/runs".length)
									const run = await until(async () => {
										const runs = await client.automations.runs.list(automation)
										return runs.data.find(({ session_id }) => session_id !== null)
									}, "the newest run for the delayed history response")
									return Response.json({
										data: [{ ...run, status: "queued", session_id: null }],
										next_page: null,
									})
								}
							}
							return response
						}
						await withDashboard(dashboardFetch, (origin) =>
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
								const pressTab = async () => {
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: "Tab",
										code: "Tab",
										windowsVirtualKeyCode: 9,
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: "Tab",
										code: "Tab",
										windowsVirtualKeyCode: 9,
									})
								}
								const preview = () =>
									evaluate<Array<{ at: string; label: string }>>(
										`Array.from(document.querySelectorAll('[aria-label="Next scheduled times"] time'),
											time => ({ at: time.dateTime, label: time.textContent }))`,
									)
								const noUpcomingOnce = async () => {
									await until(
										() =>
											evaluate<boolean>(`document.querySelector('[aria-label="Next scheduled times"]')
												?.textContent.includes("This time has passed") === true`),
										"the elapsed one-time schedule warning",
									)
									expect(await preview()).toEqual([])
								}
								const upcoming = async (expected: ReadonlyArray<string>, localTime = "9:00") => {
									const rows = await until(async () => {
										const times = await preview()
										return times[0]?.at === expected[0] ? times : undefined
									}, "the next local firing times")
									expect(rows.map(({ at }) => at)).toEqual(expected)
									expect(rows.every(({ label }) => label.includes(localTime))).toBe(true)
									return rows.map(({ at }) => at)
								}
								const newAutomation = () =>
									until(
										() =>
											evaluate<string | undefined>(
												String.raw`location.pathname.match(/^\/automations\/(auto_[^/]+)$/u)?.[1]`,
											),
										"the newly saved automation",
									)
								const workspaceSelections = () =>
									evaluate<Array<{ value: string; label: string | null }>>(
										`Array.from(document.querySelectorAll("#workspace-agent, #workspace-environment"),
											field => ({ value: field.value, label: field.selectedOptions[0]?.textContent ?? null }))`,
									)

								const savedAutomation = async () =>
									client.automations.retrieve(await newAutomation())

								await send("Page.navigate", { url: origin + "/automations/new" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`["New agent", "New environment"].every(label =>
												[...document.querySelectorAll('main form button')].some(button =>
													!button.disabled && button.textContent.trim() === label))`),
									"both in-page workspace setup actions",
								)
								expect(await workspaceSelections()).toEqual([
									{ value: "", label: "Choose an agent" },
									{ value: "", label: "Choose an environment" },
								])
								expect(
									await evaluate<string>(
										`document.querySelector('[aria-label="Trigger"] button[aria-pressed="true"]')?.textContent.trim()`,
									),
								).toBe("On demand")
								expect(
									await evaluate<boolean>(
										`document.querySelector('#automation-expression, #automation-timezone, [aria-label="Matching time zones"], [aria-label="Next scheduled times"]') === null`,
									),
								).toBe(true)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await fill("Name", "Daily reading list")
								await pressTab()
								expect(await evaluate<string>("document.activeElement.id")).toBe(
									"automation-description",
								)
								await pressTab()
								expect(await evaluate<string>("document.activeElement.id")).toBe(
									"automation-message",
								)
								await send("Input.insertText", { text: "Review the reading list." })
								await pressTab()
								expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
									"On demand",
								)
								await pressTab()
								expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
									"On a schedule",
								)
								expect(
									await evaluate<boolean>(`(() => {
										const message = document.querySelector('#automation-message').getBoundingClientRect()
										const trigger = document.querySelector('[aria-label="Trigger"]').getBoundingClientRect()
										const submit = document.querySelector('main form button[type="submit"]').getBoundingClientRect()
										return window.scrollY === 0 && message.top >= 0 && message.bottom <= trigger.top && trigger.bottom <= submit.top
									})()`),
								).toBe(true)
								await click("On a schedule")
								await send("Emulation.clearDeviceMetricsOverride")
								await fill("Schedule", "0 9 * * *")
								await fill("Timezone", "Phoenix")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('[aria-label="Matching time zones"] button')?.textContent.trim() === 'America/Phoenix'`,
										),
									"a city search to show the exact time zone",
								)
								await pressTab()
								expect(await evaluate<string>("document.activeElement.textContent.trim()")).toBe(
									"America/Phoenix",
								)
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
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.id === 'automation-timezone' &&
										document.activeElement.value === 'America/Phoenix' &&
										document.querySelector('[aria-label="Matching time zones"]') === null`),
									"the chosen zone to replace the search and restore focus",
								)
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
										'document.body.innerText.includes("six with seconds first")',
									),
								).toBe(true)
								await fill("Schedule", "30 0 9 * * *")
								const shown = await upcoming(
									newYork.map((at) => at.replace(":00.000Z", ":30.000Z")),
								)
								expect((await preview()).every(({ label }) => label.includes("9:00:30"))).toBe(true)
								const onceAt = "2027-03-18T14:25:00.000Z"
								await click("Once")
								await fill("Run once at", elapsed)
								await noUpcomingOnce()
								await fill("Run once at", onceAt.replace(".000Z", "Z"))
								await until(async () => {
									const rows = await preview()
									return rows.length === 1 && rows[0]?.at === onceAt
								}, "one firing while drafting a one-time automation")
								expect(
									await evaluate<boolean>(
										'document.querySelector("#automation-expression, #automation-timezone") === null',
									),
								).toBe(true)
								await click("On a schedule")
								await upcoming(shown)
								expect(
									await evaluate<boolean>(
										`Array.from(document.querySelectorAll("button")).some(button =>
										button.textContent.trim() === "Create automation" && button.disabled)`,
									),
								).toBe(true)
								expect(writes()).toHaveLength(0)
								const agent = await client.agents.create({
									name: "Reading list helper",
									model: "fixture",
								})
								const environment = await client.environments.create({
									name: "Reading list workspace",
								})
								await click("Refresh choices")
								await until(async () => {
									const choices = await workspaceSelections()
									return (
										choices[0]?.value === agent.id &&
										choices[0].label?.startsWith("Reading list helper v") &&
										choices[1]?.value === environment.id &&
										choices[1].label === "Reading list workspace"
									)
								}, "the visible workspace choices updated without replacing the draft")
								await click("Create automation")
								const id = await newAutomation()
								const saved = await client.automations.retrieve(id)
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
											`document.querySelector('[aria-label="Automation configuration"] code')?.textContent === "30 0 9 * * *"`,
										),
									"the exact six-field expression for the custom schedule",
								)
								await until(
									() =>
										evaluate<boolean>(
											`[...document.querySelectorAll('[aria-label="Upcoming runs"] time')].filter(item => item.textContent.includes("9:00:30")).length === 5`,
										),
									"the saved upcoming runs show their seconds",
								)
								expect(writes()).toHaveLength(1)

								await click("Edit")
								await click("On demand")
								expect(await preview()).toEqual([])
								await click("On a schedule")
								expect(await upcoming(shown)).toEqual(shown)
								const setControl = (selector: string, value: string) =>
									until(
										() =>
											evaluate<boolean>(`(() => {
												const control = document.querySelector(${JSON.stringify(selector)})
												if (!control || control.disabled) return false
												control.value = ${JSON.stringify(value)}
												control.dispatchEvent(new Event("change", { bubbles: true }))
												return true
											})()`),
										selector,
									)
								await setControl("#automation-frequency", "1")
								await setControl("#automation-local-time", "08:30")
								const mondays = [
									"2027-03-15T12:30:00.000Z",
									"2027-03-22T12:30:00.000Z",
									"2027-03-29T12:30:00.000Z",
									"2027-04-05T12:30:00.000Z",
									"2027-04-12T12:30:00.000Z",
								]
								await until(async () => {
									const times = await preview()
									return times[0]?.at === mondays[0] ? times : undefined
								}, "Mondays at 8:30 in the selected timezone")
								expect((await preview()).map(({ at }) => at)).toEqual(mondays)
								await click("Save")
								const weekly = await until(async () => {
									const read = await client.automations.retrieve(id)
									return read.revision > saved.revision ? read : undefined
								}, "the saved weekly automation")
								expect(weekly.schedule).toEqual({
									type: "cron",
									expression: "30 8 * * 1",
									timezone: "America/New_York",
								})
								expect(weekly.upcoming_runs_at).toEqual(mondays)
								const weeklySummary = "Every Monday at 08:30"
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const configuration = document.querySelector('[aria-label="Automation configuration"]')
										return configuration?.textContent.includes(${JSON.stringify(weeklySummary)}) &&
											configuration.textContent.includes('America/New_York') &&
											configuration.querySelector('code')?.textContent === '30 8 * * 1'
									})()`),
									"the weekly schedule in plain language with its zone and exact expression",
								)
								await send("Page.navigate", { url: origin + "/automations" })
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('main tbody tr')].some(row =>
										row.querySelector('a')?.getAttribute('href') === ${JSON.stringify(`/automations/${id}`)} &&
										row.textContent.includes(${JSON.stringify(weeklySummary)}) &&
										row.textContent.includes('America/New_York'))`),
									"the same schedule at a glance in the Automations list",
								)
								await send("Page.navigate", { url: `${origin}/automations/${id}` })

								await click("Edit")
								const reopened = await until(
									() =>
										evaluate<string | undefined>(
											'document.querySelector("#automation-expression")?.value',
										),
									"the reopened schedule",
								)
								expect(reopened).toBe("30 8 * * 1")
								await fill("Schedule", "30 17 * * 1,3")
								await setControl("#automation-frequency", "1-5")
								const weekdays = await upcoming(
									[
										"2027-03-12T22:30:00.000Z",
										"2027-03-15T21:30:00.000Z",
										"2027-03-16T21:30:00.000Z",
										"2027-03-17T21:30:00.000Z",
										"2027-03-18T21:30:00.000Z",
									],
									"5:30",
								)
								expect(
									await evaluate<string>('document.querySelector("#automation-local-time").value'),
								).toBe("17:30")
								await click("Save")
								const weekday = await until(async () => {
									const read = await client.automations.retrieve(id)
									return read.revision > weekly.revision ? read : undefined
								}, "the saved weekday schedule")
								expect(weekday.schedule).toEqual({
									type: "cron",
									expression: "30 17 * * 1-5",
									timezone: "America/New_York",
								})
								expect(weekday.upcoming_runs_at).toEqual(weekdays)
								await click("Edit")
								await click("On demand")
								await click("Save")
								await until(async () => {
									const read = await client.automations.retrieve(id)
									return read.schedule === null && read.revision > weekday.revision
										? read
										: undefined
								}, "the persisted on-demand trigger")
								const revised = await client.automations.retrieve(id)
								expect(revised.initial_events).toEqual(saved.initial_events)
								expect(revised.agent).toEqual(saved.agent)
								expect(revised.environment_id).toBe(saved.environment_id)

								const runFilter = '[aria-label="Run status"]'
								const filteredReads = () =>
									apiRequests.filter((request) => {
										const { pathname, searchParams } = new URL(request.url)
										return (
											request.method === "GET" &&
											pathname === `/v1/automations/${id}/runs` &&
											searchParams.get("outcome") === "waiting"
										)
									}).length
								await send("Page.navigate", { url: `${origin}/automations/${id}?runs=waiting` })
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector(${JSON.stringify(runFilter)})?.value === "waiting"`,
										),
									"the selected history filter from the URL",
								)
								await until(() => Promise.resolve(filteredReads() > 0), "the filtered run history")
								const filteredBeforeRefresh = filteredReads()
								await click("Refresh runs")
								await until(
									() => Promise.resolve(filteredReads() > filteredBeforeRefresh),
									"refreshing the selected run history",
								)

								await click("Run now")
								const run = await until(async () => {
									const page = await client.automations.runs.list(id)
									return page.data.find(
										({ trigger, session_id }) => trigger.type === "manual" && session_id !== null,
									)
								}, "the committed manual run")
								assert.ok(run.session_id)
								const session = `/sessions/${run.session_id}?from=${encodeURIComponent(`/automations/${id}/runs/${run.run}`)}`
								await until(
									() =>
										evaluate<boolean>(`
									[...document.querySelectorAll('[aria-label="Runs"] a')].some(
										link => link.getAttribute("href") === ${JSON.stringify(session)}
									)
								`),
									"automatic run history refresh",
								)
								expect(runWrites).toBe(1)
								expect(historyReads).toBeGreaterThanOrEqual(3)
								expect(
									await evaluate<string>(
										`document.querySelector(${JSON.stringify(runFilter)}).value`,
									),
								).toBe("all")

								await send("Page.navigate", { url: origin + "/automations/new" })
								await fill("Name", "One-time reading list")
								await fill("Message", "Review the reading list once.")
								await click("Once")
								await fill("Run once at", "2027-02-30T14:25:00.000Z")
								expect(await preview()).toEqual([])
								expect(
									await evaluate<boolean>(
										`Array.from(document.querySelectorAll("button")).some(button =>
										button.textContent.trim() === "Create automation" && button.disabled)`,
									),
								).toBe(true)
								await fill("Run once at", onceAt)
								await click("Create automation")
								const oneTime = await savedAutomation()
								expect(oneTime).toMatchObject({
									name: "One-time reading list",
									schedule: { type: "once", at: onceAt },
									upcoming_runs_at: [onceAt],
								})
								expect(writes()).toHaveLength(2)
								await click("Edit")
								await until(async () => {
									const rows = await preview()
									return rows.length === 1 && rows[0]?.at === onceAt
								}, "the reopened one-time schedule")
								await evaluate(`(() => {
                                    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
                                    document.dispatchEvent(new Event("visibilitychange"))
                                })()`)
								await evaluate(`(() => {
                                    Date.now = () => ${Date.parse(onceAt)}
                                    delete document.visibilityState
                                    document.dispatchEvent(new Event("visibilitychange"))
                                })()`)
								await noUpcomingOnce()
								expect(
									await evaluate<boolean>(
										`[...document.querySelectorAll("button")].some(button => button.textContent.trim() === "Save" && !button.disabled)`,
									),
								).toBe(true)
								await fill("Run once at", elapsed)
								await noUpcomingOnce()
								expect(
									await evaluate<boolean>(
										`Array.from(document.querySelectorAll("button")).some(button =>
										button.textContent.trim() === "Save" && button.disabled)`,
									),
								).toBe(true)
								await click("On demand")
								await click("Save")
								await until(async () => {
									const read = await client.automations.retrieve(oneTime.id)
									return read.schedule === null && read.revision > oneTime.revision
								}, "removing a one-time schedule")

								const otherAgent = await client.agents.create({
									name: "Meeting recap helper",
									model: "fixture",
								})
								const otherEnvironment = await client.environments.create({
									name: "Review workspace",
								})
								const firstPage = await client.agents.list({ limit: 1, order: "desc" })
								expect(firstPage.next_page).not.toBeNull()
								const selectedAgent = firstPage.data[0]?.id === otherAgent.id ? agent : otherAgent
								const writesBeforeWorkspaceChoice = writes().length
								await send("Page.navigate", { url: origin + "/automations/new" })
								await fill("Name", "Reading follow-up")
								await fill("Message", "Find three useful follow-up readings.")
								await until(
									() =>
										evaluate<boolean>(`['agent', 'environment'].every(kind =>
										document.getElementById('workspace-' + kind)?.options.length === 3)`),
									"both workspace choices in each picker",
								)
								const selectedWorkspace = () =>
									evaluate<{ agent: string; environment: string }>(`({
									agent: document.getElementById('workspace-agent').value,
									environment: document.getElementById('workspace-environment').value,
								})`)
								const saveDisabled = () =>
									evaluate<boolean>(`[...document.querySelectorAll('main button')]
									.some(button => button.textContent.trim() === 'Create automation' && button.disabled)`)
								expect(await selectedWorkspace()).toEqual({ agent: "", environment: "" })
								expect(await saveDisabled()).toBe(true)
								const chooseWorkspace = (kind: "agent" | "environment", id: string) =>
									evaluate(`(() => {
										const select = document.getElementById(${JSON.stringify("workspace-" + kind)})
										select.value = ${JSON.stringify(id)}
										select.dispatchEvent(new Event('change', { bubbles: true }))
									})()`)
								await chooseWorkspace("agent", selectedAgent.id)
								expect(await saveDisabled()).toBe(true)
								expect(writes()).toHaveLength(writesBeforeWorkspaceChoice)
								await chooseWorkspace("environment", otherEnvironment.id)
								await click("Create automation")
								const defaultId = await newAutomation()
								expect(await client.automations.retrieve(defaultId)).toMatchObject({
									name: "Reading follow-up",
									agent: { id: selectedAgent.id, version: selectedAgent.version },
									environment_id: otherEnvironment.id,
									schedule: null,
									upcoming_runs_at: [],
								})
								const newest = await client.agents.update(selectedAgent.id, {
									version: selectedAgent.version,
									name: "Newer review instructions",
								})
								expect(newest.version).toBeGreaterThan(selectedAgent.version)
								const pinnedLabel = `${selectedAgent.name} v${selectedAgent.version} (${selectedAgent.model.id})`
								const pickedAgentLabel = () =>
									evaluate<string>(
										`document.querySelector('#workspace-agent').selectedOptions[0].textContent.trim()`,
									)
								paginateAgents = true
								await send("Page.navigate", { url: origin + "/automations/" + defaultId })
								await click("Edit")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('main')?.innerText.includes("Runs use agent v${selectedAgent.version}.") &&
											[...document.querySelectorAll('main button')].some(button => button.textContent.trim() === "Load more agents")`),
									"the saved Agent revision read independently of its catalog page",
								)
								expect(agentPages.length).toBeGreaterThan(0)
								expect(agentPages.every(({ cursor }) => cursor === null)).toBe(true)
								expect(agentPages.flatMap(({ data }) => data.map(({ id }) => id))).not.toContain(
									selectedAgent.id,
								)
								expect(await pickedAgentLabel()).toBe(pinnedLabel)
								expect(
									await evaluate<boolean>(
										`document.querySelector('main')?.innerText.includes("The selected agent is no longer available.")`,
									),
								).toBe(false)
								holdRevision = { id: selectedAgent.id, version: selectedAgent.version }
								try {
									await send("Page.reload")
									await click("Edit")
									await until(
										() => revisionRequested,
										"the held check for the saved Agent revision",
									)
									await click("Load more agents")
									await until(
										() =>
											evaluate<boolean>(`document.querySelector('#workspace-agent') !== null &&
												![...document.querySelectorAll('main button')].some(button => button.textContent.trim() === "Load more agents")`),
										"the last Agent page rendered while the saved Agent revision is held",
									)
									expect(
										agentPages.filter(({ cursor }) => cursor !== null).flatMap(({ data }) => data),
									).toEqual([
										expect.objectContaining({ id: selectedAgent.id, version: newest.version }),
									])
									expect(await pickedAgentLabel()).toBe("Checking agent…")
								} finally {
									releaseRevision.resolve()
								}
								await until(
									async () => (await pickedAgentLabel()) === pinnedLabel,
									"the saved revision restored to the populated Agent picker",
								)
								await chooseWorkspace("environment", environment.id)
								await click("Save")
								const edited = await until(async () => {
									const snapshot = await client.automations.retrieve(defaultId)
									return snapshot.revision === 2 ? snapshot : undefined
								}, "the edited Automation")
								expect(edited.agent).toMatchObject({
									id: selectedAgent.id,
									version: selectedAgent.version,
								})
								expect(edited.environment_id).toBe(environment.id)
								expect((await client.automations.runs.list(defaultId)).data).toEqual([])
								expect(writes()).toHaveLength(writesBeforeWorkspaceChoice + 1)

								const onEvent = await client.automations.create({
									name: "Review new workspace files",
									agent: agent.id,
									environment_id: environment.id,
									...(saved.initial_events === null
										? {}
										: { initial_events: saved.initial_events }),
									platform_triggers: [{ event: "file.created" }],
									polling: { url: "https://feed.example.com/files", every_seconds: 86_400 },
								})
								expect(await client.automations.retrieve(onEvent.id)).toMatchObject({
									schedule: null,
									triggers: { platform: [{ event: "file.created" }], polling: true },
								})
								const scheduled = await client.automations.retrieve(id)
								await client.automations.update(id, {
									revision: scheduled.revision,
									schedule: weekly.schedule,
									platform_triggers: [{ event: "file.created" }],
								})
								await send("Page.navigate", { url: origin + "/automations" })
								const scheduleCell = (id: string) =>
									until(
										() =>
											evaluate<
												string | undefined
											>(`[...document.querySelectorAll('main tbody tr')].find(row =>
												row.querySelector('a')?.getAttribute('href') === ${JSON.stringify(`/automations/${id}`)})?.cells[1]?.innerText`),
										`the schedule and events for ${id}`,
									)
								expect(await scheduleCell(onEvent.id)).toBe("Platform event · Polling")
								expect(await scheduleCell(defaultId)).toBe("No schedule")
								expect(await scheduleCell(id)).toBe(
									`${weeklySummary} America/New_York · Platform event`,
								)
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

it.skipIf(!required && !chrome)(
	"starts the scheduled Automation from the catalog and creates its first workspace resources in place",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === "fixture"),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const { click, fill } = connectionControls(browser)
								const task = "Summarize changes to the reading list."
								const workspace = (kind: "agent" | "environment") =>
									until(
										() => evaluate<string>(`document.querySelector('#workspace-${kind}')?.value`),
										`the selected ${kind}`,
									)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: true,
								})
								const catalog = "/integrations?view=catalog&category=trigger&q=schedule"
								await send("Page.navigate", { url: origin + catalog })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('li')].some(row => {
											const label = row.firstElementChild;
											const link = row.querySelector(':scope > a[href^="/automations/new"]');
											if (label?.textContent.trim() !== "Scheduled trigger" || !link) return false;
											link.click();
											return true;
										})`),
									"the schedule setup action in the catalog",
								)
								await until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Trigger"] button')].some(
											button => button.textContent.trim() === "On a schedule" && button.getAttribute("aria-pressed") === "true"
										) && Boolean(document.querySelector("#automation-expression"))`),
									"the selected schedule and its controls",
									6000,
								)
								expect((await owner.automations.list()).data).toEqual([])
								await fill("#automation-name", "Weekly research")
								await fill("#automation-message", task)
								await fill("#automation-expression", "0 13 * * 1")
								await fill("#automation-timezone", "Etc/UTC")
								const documentStart = await evaluate<number>("performance.timeOrigin")
								const restoredDraft = (focus: string) =>
									until(
										() =>
											evaluate<boolean>(`location.pathname === '/automations/new' &&
												performance.timeOrigin === ${documentStart} &&
												document.activeElement?.textContent.trim() === ${JSON.stringify(focus)} &&
												document.querySelector('#automation-name')?.value === 'Weekly research' &&
												document.querySelector('#automation-message')?.value === ${JSON.stringify(task)} &&
												document.querySelector('#automation-expression')?.value === '0 13 * * 1' &&
												document.querySelector('#automation-timezone')?.value === 'Etc/UTC' &&
												document.documentElement.scrollWidth <= innerWidth`),
										`the Automation draft and focus returned to ${focus}`,
									)

								await click("New environment")
								await fill("#session-setup-environment", "Discard this name")
								await click("Cancel")
								await restoredDraft("New environment")
								expect((await owner.environments.list()).data).toEqual([])

								await click("New agent")
								await fill("#session-setup-agent", "Research helper")
								await fill("#session-setup-model", "fixture")
								await fill("#session-setup-instructions", "Cite the reading list.")
								await click("Create agent")
								await restoredDraft("New agent")
								const agent = await owner.agents.retrieve(await workspace("agent"))
								expect(agent).toMatchObject({
									name: "Research helper",
									system: "Cite the reading list.",
								})
								expect((await owner.agents.list()).data.map(({ id }) => id)).toEqual([agent.id])

								await click("New environment")
								await fill("#session-setup-environment", "Research workspace")
								await click("Create environment")
								await restoredDraft("New environment")
								const environment = await owner.environments.retrieve(
									await workspace("environment"),
								)
								expect(environment.name).toBe("Research workspace")
								expect((await owner.environments.list()).data.map(({ id }) => id)).toEqual([
									environment.id,
								])
								expect((await owner.automations.list()).data).toEqual([])

								await click("Create automation")
								const saved = await until(
									async () => (await owner.automations.list()).data[0],
									"one saved Automation",
								)
								expect((await owner.automations.list()).data.map(({ id }) => id)).toEqual([
									saved.id,
								])
								expect(await owner.automations.retrieve(saved.id)).toMatchObject({
									name: "Weekly research",
									agent: { id: agent.id, version: agent.version },
									environment_id: environment.id,
									schedule: { type: "cron", expression: "0 13 * * 1", timezone: "Etc/UTC" },
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: task }] },
									],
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
