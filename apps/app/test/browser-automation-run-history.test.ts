import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { archiveUsedAgent } from "../../api/test/helpers/ArchiveUsedAgent.ts"
import { startToolPauseFixture, toolPauseExample } from "../../api/test/workerd/ToolPauseFixture.ts"
import { TEST_API_KEY as WORKERD_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import {
	enterDashboardKey,
	reserveVerticalScrollGutter,
	until,
	withChrome,
} from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"opens, filters, and returns to runs across Automations in the active workspace",
	{ timeout: 65_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const other = await client.workspaces.create({ name: "Other workflow workspace" })
						const foreign = client.withOptions({ workspace: other.id })
						const report = await client.automations.create({
							name: "Send reports",
							start: "send",
							nodes: { send: { type: "end", result: "Report complete" } },
						})
						const reviewDefinition = {
							name: "Review orders",
							start: "review",
							nodes: {
								review: {
									type: "http",
									method: "GET",
									url: "https://orders.example.com/review",
									headers: { "x-order": "{{trigger.body.reference}}" },
									then: { out: null, error: null },
								},
							},
						} as const
						const [review, competing] = await Promise.all([
							client.automations.create(reviewDefinition),
							client.automations.create(reviewDefinition),
						])
						const privateJob = await foreign.automations.create({
							name: "Private operations",
							start: "done",
							nodes: { done: { type: "end" } },
						})
						const [completed, failed, competingRun, privateRun] = await Promise.all([
							client.automations.run(report.id),
							client.automations.runWithInput(review.id, {
								input: { reference: "line one\nline two" },
							}),
							client.automations.runWithInput(competing.id, {
								input: { reference: "line one\nline two" },
							}),
							foreign.automations.run(privateJob.id),
						])
						await until(async () => {
							const [success, failure, competingFailure, isolated] = await Promise.all([
								client.automationRuns.retrieve(completed.id),
								client.automationRuns.retrieve(failed.id),
								client.automationRuns.retrieve(competingRun.id),
								foreign.automationRuns.retrieve(privateRun.id),
							])
							return (
								success.status === "succeeded" &&
								failure.status === "failed" &&
								competingFailure.status === "failed" &&
								isolated.status === "succeeded"
							)
						}, "workspace runs to finish")
						await client.automations.archive(review.id)
						const failure = (await client.automationRuns.retrieve(failed.id)).error
						assert.ok(failure)
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, fill, text, link } = connectionControls(browser)
								await browser.send("Page.navigate", { url: origin + "/automations" })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await click("Workflow runs", "a")
								await text("Send reports · Run #1")
								await text("Review orders")
								expect(
									await browser.evaluate<boolean>(
										"document.body.innerText.includes('Private operations')",
									),
								).toBe(false)
								const targetRun = `/automations/${review.id}/runs/${failed.run}`
								const otherRun = `/automations/${competing.id}/runs/${competingRun.run}`
								const hasRun = (path: string) =>
									browser.evaluate<boolean>(
										`Array.from(document.querySelectorAll('table a')).some(link => new URL(link.href).pathname === ${JSON.stringify(path)})`,
									)
								expect(await hasRun(otherRun)).toBe(true)
								await until(
									() =>
										browser.evaluate<boolean>(`[...document.querySelectorAll('tr')].some(row => {
									if (![...row.querySelectorAll('a')].some(link => new URL(link.href).pathname === ${JSON.stringify(targetRun)})) return false
									const filter = row.querySelector('a[aria-label="Filter to this workflow"]')
									if (!filter) return false
									filter.click()
									return true
								})`),
									"the workflow filter on the selected run",
								)
								await text("Clear workflow filter")
								await click("Failed", "a")
								await text("Review orders · Run #1")
								const listPath = `/automations/runs?status=failed&automation_id=${review.id}`
								const path = `${targetRun}?from=${encodeURIComponent(listPath)}`
								expect(await link("Review orders · Run #1")).toBe(origin + path)
								expect(await hasRun(otherRun)).toBe(false)
								await click("Review orders · Run #1", "a")
								await text(failure.message)
								await click("Workflow runs", "a")
								await text("Review orders · Run #1")
								expect(await browser.evaluate<string>("location.href")).toBe(origin + listPath)
								await click("Clear workflow filter", "a")
								await until(() => hasRun(otherRun), "the other failed workflow")
								expect(await browser.evaluate<string>("location.href")).toBe(
									origin + "/automations/runs?status=failed",
								)
								await click("Choose Workflow")
								await fill("#workspace-find-run-history-workflow-name", "Review orders")
								await click("Search")
								await click("Review orders · Archived")
								await until(() => hasRun(targetRun), "the archived workflow run found by name")
								expect(await hasRun(otherRun)).toBe(false)
								expect(await browser.evaluate<string>("location.href")).toBe(origin + listPath)
							}),
						)
						expect(
							apiRequests
								.map(({ url }) => new URL(url))
								.some(
									({ pathname, searchParams }) =>
										pathname === "/v1/automation_runs" &&
										searchParams.get("outcome") === "failed" &&
										!searchParams.has("status") &&
										searchParams.get("automation_id") === review.id,
								),
						).toBe(true)
						expect(
							apiRequests
								.map(({ url }) => new URL(url))
								.some(
									({ pathname, searchParams }) =>
										pathname === "/v1/automations" &&
										searchParams.get("name") === "Review orders" &&
										searchParams.get("include_archived") === "true",
								),
						).toBe(true)
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"opens the exact Automation version from a run and keeps the live workflow separate",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const client = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const automation = await client.automations.create({
							name: "Route reports",
							start: "original",
							nodes: { original: { type: "end", result: "Original rule" } },
						})
						const run = await client.automations.run(automation.id)
						await until(async () => {
							const saved = await client.automationRuns.retrieve(run.id)
							return saved.status === "succeeded" && saved.result === "Original rule"
						}, "the original Automation run to finish")
						await client.automations.update(automation.id, {
							revision: automation.revision,
							name: "Route inventory reports",
							start: "updated",
							nodes: { updated: { type: "end", result: "Updated rule" } },
						})
						const overview = `/automations/${automation.id}`
						const runPath = `${overview}/runs/${run.run}?runs=completed`
						const versionPath = `${overview}?version=${automation.revision}&run=${run.run}&runs=completed`
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { click, fill, link, text } = connectionControls(browser)
								await browser.send("Page.navigate", { url: origin + runPath })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await text("Automation version")
								expect(await link("Revision 1")).toBe(origin + versionPath)
								await browser.send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 840,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await click("Revision 1", "a")
								await text("Route reports · Revision 1")
								expect(await browser.evaluate<string>("document.activeElement.tagName")).toBe("H1")
								await text("Starts here")
								expect(
									await browser.evaluate<boolean>(
										"document.documentElement.scrollWidth <= innerWidth && document.querySelector('[aria-label=\"Selected workflow node\"]') === null",
									),
								).toBe(true)
								await click("Workflow map", "summary")
								await until(
									() =>
										browser.evaluate<boolean>(
											"document.querySelector('[aria-label=\"Selected workflow node\"]')?.textContent.includes('Original rule') === true",
										),
									"the exact saved step on the workflow map",
								)
								await click("Workflow YAML", "summary")
								await text("result: Original rule")
								expect(
									await browser.evaluate<boolean>(
										"document.body.innerText.includes('Updated rule')",
									),
								).toBe(false)
								expect(await link(`Run #${run.run}`)).toBe(origin + runPath)
								await click(`Run #${run.run}`, "a")
								await text("Automation version")
								expect(await browser.evaluate<string>("location.href")).toBe(origin + runPath)

								expect(
									await browser.evaluate<number>(
										'fetch("/auth/sign-out", { method: "POST" }).then(r => r.status)',
									),
								).toBe(204)
								await browser.send("Page.navigate", { url: origin + versionPath })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await text("Route reports · Revision 1")
								expect(await browser.evaluate<string>("location.href")).toBe(origin + versionPath)
								await click("Workflow YAML", "summary")
								await text("result: Original rule")

								await browser.send("Page.navigate", { url: origin + overview })
								await click("Version history")
								await fill("#automation-version-revision", "2")
								await click("View version")
								await text("Route inventory reports · Revision 2")
								await click("Workflow YAML", "summary")
								await text("result: Updated rule")

								await browser.send("Page.navigate", { url: origin + overview + "?version=999" })
								await text("This Automation revision is unavailable.")
								expect(
									await browser.evaluate<boolean>(
										"document.querySelector('main summary') === null",
									),
								).toBe(true)
							}),
						)
						expect(await client.automations.retrieve(automation.id)).toMatchObject({
							revision: 2,
							start: "updated",
							run_count: 1,
						})
					} finally {
						await client.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"filters completed Automation runs across revisions without hiding older matching runs",
	{ timeout: 80_000, tags: ["acceptance"] },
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
						fetch: (input, init) => {
							const request = new Request(input, init)
							expect(new URL(request.url).origin).toBe("https://api.test")
							return apiFetch(request)
						},
					})
					try {
						const agent = await owner.agents.create({
							name: "Reading reviewer",
							model: "gpt-4o-mini",
						})
						const workspace = await owner.environments.create({ name: "Reading workspace" })
						const automation = await owner.automations.create({
							name: "Review incoming requests",
							agent: agent.id,
							environment_id: workspace.id,
							initial_events: [
								{
									type: "user.message",
									content: [{ type: "text", text: "Review the reading list." }],
								},
							],
						})
						const first = await owner.automations.run(automation.id)
						await until(async () => {
							const saved = await owner.automationRuns.retrieve(first.id)
							return saved.status === "started" && saved.first_turn?.status === "completed"
						}, "the original task to finish")
						await owner.automations.update(automation.id, {
							revision: automation.revision,
							start: "check",
							nodes: {
								check: {
									type: "if",
									cases: [
										{
											when: { all: [{ value: "{{trigger.body.review}}", op: "equals", to: true }] },
											then: "review",
										},
									],
									else: "finish",
								},
								review: {
									type: "approve",
									message: "Review the request",
									then: { approved: "finish", declined: null, timed_out: null },
								},
								finish: { type: "end", result: "{{trigger.body.name}}" },
							},
						})
						const held = await owner.automations.runWithInput(automation.id, {
							input: { name: "Held request", review: true },
						})
						await until(async () => {
							const saved = await owner.automationRuns.retrieve(held.id)
							return saved.status === "waiting" && saved.wait?.kind === "approval"
						}, "the middle run to wait for approval")
						const newest = await owner.automations.runWithInput(automation.id, {
							input: { name: "Finished request", review: false },
						})
						await until(async () => {
							const saved = await owner.automationRuns.retrieve(newest.id)
							return saved.status === "succeeded" && saved.result === "Finished request"
						}, "the Workflow run to finish")
						const path = "/automations/" + automation.id
						const queries: Array<URLSearchParams> = []
						await withDashboard(
							(input, init) => {
								const request = new Request(input, init)
								const url = new URL(request.url)
								if (request.method === "GET" && url.pathname === "/v1" + path + "/runs") {
									queries.push(new URLSearchParams(url.searchParams))
									url.searchParams.set("limit", "1")
									return apiFetch(new Request(url, request))
								}
								return apiFetch(request)
							},
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { evaluate, send } = browser
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
									if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
									button.click()
									return true
								})`),
											label,
										)
									const choose = (outcome: string, label: string) =>
										until(
											() =>
												evaluate<boolean>(`(() => {
									const select = document.querySelector('[aria-label="Run status"]')
									const option = [...(select?.options ?? [])].find(item => item.value === ${JSON.stringify(outcome)})
									if (option?.textContent.trim() !== ${JSON.stringify(label)}) return false
									select.value = option.value
									select.dispatchEvent(new Event("change", { bubbles: true }))
									return true
								})()`),
											"the " + label + " filter",
											5000,
										)
									const expectRows = (
										numbers: ReadonlyArray<number>,
										labels: ReadonlyArray<string>,
									) =>
										until(
											() =>
												evaluate<boolean>(`(() => {
									const rows = [...document.querySelectorAll('[aria-label="Runs"] tbody tr')].filter(row => row.cells.length > 2)
									return JSON.stringify(rows.map(row => [row.cells[0].textContent.trim(), row.cells[2].textContent.trim()]))
										=== ${JSON.stringify(JSON.stringify(numbers.map((number, index) => ["#" + number, labels[index]])))}
								})()`),
											"the exact runs and visible statuses",
										)
									await send("Page.navigate", { url: origin + path })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await until(
										() =>
											evaluate<boolean>(
												"document.querySelector('[aria-label=\"Runs\"] tbody tr')?.cells.length > 2",
											),
										"run history",
									)
									await choose("completed", "Completed")
									await expectRows([newest.run], ["Completed"])
									await click("Older runs")
									await expectRows([newest.run, first.run], ["Completed", "Completed"])

									await until(
										() =>
											evaluate<boolean>(`(() => {
											const runs = document.querySelector('[aria-label="Runs"]')
											const details = [...(runs?.querySelectorAll('thead th') ?? [])].findIndex(cell => cell.textContent === "Details")
											const [workflow, session] = runs?.querySelectorAll('tbody tr') ?? []
											return runs?.innerText.includes("3 total runs") &&
												workflow?.cells[details]?.innerText.includes("Finished request") &&
												session?.cells[details]?.querySelector('a')?.innerText === "Open session" &&
												!!document.querySelector('section[aria-labelledby="automation-workflow-heading"] [aria-label="Workflow map"]')
										})()`),
										"run details, total, and the Workflow for a branch that completes without a Session",
										5000,
									)
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
									await until(
										() =>
											evaluate<boolean>(`(() => {
											const [workflow, session] = [...document.querySelectorAll('[aria-label="Runs"] > ul > li')]
											return workflow?.innerText.includes("Finished request") &&
												session?.innerText.includes("Open session")
										})()`),
										"both run details in the phone-width cards",
									)
									const viewport = await reserveVerticalScrollGutter(browser)
									expect(viewport.scroll).toBeLessThanOrEqual(viewport.client)
									await send("Emulation.clearDeviceMetricsOverride")
									expect(
										queries.some(
											(query) => query.get("outcome") === "completed" && query.has("page"),
										),
									).toBe(true)
									await choose("waiting", "Waiting")
									await expectRows([held.run], ["Waiting"])
								}),
						)
						// Check the SDK surface independently of Chrome's request log and selected rows.
						const completed = await owner.automations.runs.list(automation.id, {
							outcome: "completed",
							limit: 1,
						})
						expect(completed.data.map((run) => [run.id, run.status])).toEqual([
							[newest.id, "succeeded"],
						])
						expect((await completed.getNextPage()).data.map((run) => [run.id, run.status])).toEqual(
							[[first.id, "started"]],
						)
						expect(
							(
								await owner.automations.runs.list(automation.id, {
									outcome: "completed",
									order: "asc",
								})
							).data.map(({ id }) => id),
						).toEqual([first.id, newest.id])

						expect(
							(
								await owner.automations.runs.list(automation.id, {
									status: "started",
									outcome: "completed",
								})
							).data.map((run) => run.id),
						).toEqual([first.id])
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"recovers the first manual Automation request and follows the original result on its overview",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const fixture = await startToolPauseFixture(signal)
		const owner = new Checkfu({
			dangerouslyAllowBrowser: true,
			baseURL: fixture.baseUrl,
			apiKey: WORKERD_API_KEY,
		})
		try {
			const { task, result, reply } = toolPauseExample
			const automation = await owner.automations.create(
				{
					name: "Find a title on the shelf",
					agent: fixture.agentId,
					environment_id: fixture.environmentId,
					custom_tools: "wait",
					initial_events: [{ type: "user.message", content: [{ type: "text", text: task }] }],
				},
				{ idempotencyKey: "create-shelf-lookup" },
			)
			const path = `/automations/${automation.id}`
			const firstResponse = Promise.withResolvers<void>()
			const runKeys: Array<string> = []
			await withDashboard(
				async (input, init) => {
					const request = new Request(input, init)
					const { pathname, search } = new URL(request.url)
					const forward = new Request(fixture.baseUrl + pathname + search, request)
					if (pathname !== `/v1${path}/run` || request.method !== "POST") {
						return fetch(forward)
					}
					const key = request.headers.get("idempotency-key")
					assert.ok(key)
					runKeys.push(key)
					const firstRequest = runKeys.length === 1
					const response = await fetch(forward)
					if (!firstRequest) {
						return response
					}
					expect(response.ok).toBe(true)
					await firstResponse.promise
					await response.body?.cancel()
					return new Response(null, { status: 401 })
				},
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { evaluate, send } = browser
						const card = `document.querySelector('[aria-label="Latest requested run"]')`
						const showsResult = (label: string) =>
							until(
								() => evaluate<boolean>(`${card}?.innerText.includes(${JSON.stringify(label)})`),
								`the requested run reports ${label}`,
								12_000,
							)
						await send("Emulation.setDeviceMetricsOverride", {
							width: 360,
							height: 850,
							deviceScaleFactor: 1,
							mobile: false,
						})
						await send("Page.navigate", { url: origin + path })
						await enterDashboardKey(browser, WORKERD_API_KEY)
						await evaluate("document.querySelector('button[type=submit]').click()")
						const history = `document.querySelector('[aria-label="Runs"]')`
						const firstRun = `[...document.querySelectorAll('main button')].find(button => button.textContent === 'Run now')`
						const pressEnter = async () => {
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Enter",
								code: "Enter",
								windowsVirtualKeyCode: 13,
								text: "\r",
							})
							await send("Input.dispatchKeyEvent", {
								type: "keyUp",
								key: "Enter",
								code: "Enter",
								windowsVirtualKeyCode: 13,
							})
						}
						const empty = await until(
							() =>
								evaluate<{
									filter: boolean
									table: boolean
									primaryActions: number
								} | null>(`(() => {
								const history = ${history}
								if (!history?.innerText.includes("No runs yet.")) return null
								return {
									filter: history.querySelector("select") !== null,
									table: history.querySelector("table") !== null,
									primaryActions: [...document.querySelectorAll('main button')]
										.filter(button => !button.disabled && button.textContent === "Run now").length,
								}
							})()`),
							"the settled initial run history",
						)
						const openedAt = await evaluate<number>("performance.timeOrigin")
						try {
							expect(
								await evaluate<boolean>(`(() => {
								const button = ${firstRun}
								button?.focus()
								return !!button && document.activeElement === button
							})()`),
							).toBe(true)
							await pressEnter()
							await until(() => runKeys.length === 1, "the held first run request")
							expect(
								await evaluate<unknown>(`(() => {
									const active = document.querySelector('main button[aria-busy="true"]')
									const withInput = [...document.querySelectorAll('main button')].find(button =>
										button.textContent.trim() === "Run with input")
									return {
										label: active?.textContent,
										disabled: active?.disabled,
										inputDisabled: withInput?.disabled,
									}
								})()`),
							).toEqual({ label: "Starting run…", disabled: true, inputDisabled: true })
							expect(empty).toEqual({ filter: false, table: false, primaryActions: 1 })
							expect(
								await evaluate<string>(
									`(${history}).querySelector('[role="status"]')?.textContent`,
								),
							).toBe("Waiting for run history…")
							await pressEnter()
							expect(runKeys).toHaveLength(1)
						} finally {
							firstResponse.resolve()
						}
						await until(
							() =>
								evaluate<boolean>(`document.activeElement?.id === "automation-run-sign-in-key"`),
							"the focused sign-in form for the first accepted run",
						)
						expect(await evaluate<string>("location.pathname")).toBe(path)
						expect(
							await evaluate<number>(
								'fetch("/auth/sign-out", { method: "POST" }).then(response => response.status)',
							),
						).toBe(204)
						await send("Input.insertText", { text: WORKERD_API_KEY })
						await pressEnter()
						await until(
							() => evaluate<boolean>(`document.activeElement?.textContent.trim() === "Retry run"`),
							"focus on explicit retry after sign-in",
						)
						expect(await evaluate<number>("performance.timeOrigin")).toBe(openedAt)
						expect(runKeys).toHaveLength(1)
						await pressEnter()
						await until(() => runKeys.length === 2, "the replay of the original run request")
						expect(runKeys).toEqual([expect.any(String), runKeys[0]])
						const run = await until(async () => {
							const [item] = (await owner.automations.runs.list(automation.id)).data
							return item?.first_turn?.status === "running" ? item : undefined
						}, "the independent API sees the first running task")
						const session = run.session_id
						assert.ok(session)
						await showsResult("Running")
						const runPath = `${path}/runs/${run.run}`
						fixture.requestTool()
						const call = await until(async () => {
							const events = await fixture.listAllEvents(session)
							return events.find(({ type }) => type === "agent.custom_tool_use")
						}, "the persisted tool call on the exact Session")
						assert.ok(call.tool_use_id)
						await showsResult("Waiting on you")
						const pause = await until(async () => {
							const { data } = await owner.sessions.events.list(session, {
								limit: 1,
								order: "desc",
								types: ["session.status_idle"],
							})
							const [event] = data
							return event?.type === "session.status_idle" &&
								event.stop_reason.type === "requires_action"
								? event.stop_reason
								: undefined
						}, "the API's exact outstanding tool request")
						expect(pause.event_ids).toEqual([call.tool_use_id])
						expect(
							(await owner.automations.runs.list(automation.id, { outcome: "waiting" })).data,
						).toMatchObject([{ id: run.id, first_turn: { status: "requires_action" } }])
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const history = document.querySelector('[aria-label="Runs"]');
								if (history.querySelector('select')?.value !== "all") return false;
								const link = [...history.querySelectorAll('a')].find((entry) =>
									entry.getAttribute('href') === ${JSON.stringify(runPath)} && entry.getClientRects().length > 0);
								const row = link?.closest('li, tr');
								const time = row?.querySelector('time') ?? row?.lastElementChild;
								if (!time || !row.innerText.includes('Waiting on you') || !row.innerText.includes('On request')) return false;
								const session = [...row.querySelectorAll('a')].find((entry) => entry.textContent === 'Open session');
								if (session?.pathname !== ${JSON.stringify(`/sessions/${session}`)} ||
									new URL(session.href).searchParams.get('from') !== ${JSON.stringify(runPath)}) return false;
								const bounds = history.getBoundingClientRect();
								const range = document.createRange();
								range.selectNodeContents(time);
								const stamp = range.getBoundingClientRect();
								return stamp.width > 0 && stamp.left >= bounds.left && stamp.right <= bounds.right &&
									document.documentElement.scrollWidth <= innerWidth;
							})()`),
							"the run result, trigger and timestamp are visible at phone width",
						)
						expect(
							await evaluate<
								string | null
							>(`[...document.querySelectorAll('[aria-label="Runs"] li time')]
								.find((element) => element.getClientRects().length > 0)?.getAttribute('datetime')`),
						).toBe(run.created_at)
						await send("Emulation.clearDeviceMetricsOverride")
						const sessionLink = await evaluate<string>(`[...${card}.querySelectorAll('a')]
							.find((link) => link.textContent === 'Open session').getAttribute('href')`)
						const linkedSession = new URL(sessionLink, origin)
						expect(linkedSession.pathname).toBe(`/sessions/${session}`)
						expect(linkedSession.searchParams.get("from")).toBe(`${path}/runs/${run.run}`)
						const runTab = await browser.openTab(origin + runPath)
						await runTab.send("Emulation.setDeviceMetricsOverride", {
							width: 390,
							height: 844,
							deviceScaleFactor: 1,
							mobile: true,
						})
						const actionLink = (label: string) =>
							until(
								() =>
									runTab.evaluate<string>(`[...document.querySelectorAll('main header a')]
									.find((link) => link.textContent.trim() === ${JSON.stringify(label)})?.href`),
								label + " on the Run page",
								5000,
							)
						const reviewLink = await actionLink("Review tool request")
						const review = new URL(reviewLink)
						expect(review.pathname).toBe(`/sessions/${session}`)
						expect(review.searchParams.get("from")).toBe(runPath)
						expect(review.searchParams.get("review")).toBe(pause.event_ids[0])
						await runTab.evaluate(`[...document.querySelectorAll("main header a")]
							.find(link => link.href === ${JSON.stringify(reviewLink)}).click()`)
						const toolName = JSON.stringify(toolPauseExample.call.name)
						await until(
							() =>
								runTab.evaluate<boolean>(`(() => {
								const summary = document.activeElement;
								const tool = summary?.closest("details[open]");
								if (summary?.localName !== "summary" || !summary.innerText.includes(${toolName}) ||
									!tool?.innerText.includes("River Maps")) return false;
								const result = tool.querySelector('textarea[aria-label="Result"]');
								if (!result) return false;
								result.focus();
								return true;
							})()`),
							"focus on the pending tool card and its editable result",
						)
						await runTab.send("Input.insertText", { text: result })
						await runTab.evaluate(`[...document.activeElement.closest('form').querySelectorAll('button')]
							.find(button => button.textContent.trim() === "Send result").click()`)
						const savedResult = await until(async () => {
							const { data } = await owner.sessions.events.list(session, {
								types: ["user.custom_tool_result"],
							})
							return data.length === 0 ? undefined : data
						}, "the result saved for the exact pending call")
						expect(savedResult).toMatchObject([
							{
								type: "user.custom_tool_result",
								custom_tool_use_id: call.tool_use_id,
								content: [{ type: "text", text: result }],
							},
						])
						await send("Page.bringToFront")
						fixture.finishReply()
						const terminal = await until(async () => {
							const events = await fixture.listAllEvents(session)
							return events.find(
								(event) =>
									event.type === "session.status_idle" &&
									event.turn === 1 &&
									event.stop_reason?.type === "end_turn",
							)
						}, "the original task's committed terminal event")
						expect(await owner.automations.runs.retrieve(automation.id, run.run)).toMatchObject({
							session_id: session,
							first_turn: { status: "completed", event_seq: terminal.seq },
						})
						expect(
							(await fixture.listAllEvents(session)).filter(({ type }) => type === "agent.message"),
						).toMatchObject([{ content: [{ text: reply }] }])
						await showsResult("Completed")
						await until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Runs"] tbody tr')]
								.some((row) => row.cells[0]?.textContent === ${JSON.stringify(`#${run.run}`)} &&
									row.cells[2]?.textContent === 'Completed')`),
							"the matching history row has the same result",
						)
						expect(await evaluate<number>("performance.timeOrigin")).toBe(openedAt)
						expect(await evaluate<string>("location.pathname")).toBe(path)
						expect(runKeys).toEqual([expect.any(String), runKeys[0]])
						await runTab.send("Page.bringToFront")
						await runTab.evaluate(`[...document.querySelectorAll("main header a")]
							.find(link => link.getAttribute("href") === ${JSON.stringify(runPath)} &&
								link.textContent.trim() === ${JSON.stringify(`Run #${run.run}`)}).click()`)
						await actionLink("Open session")
						await runTab.send("Page.navigate", { url: reviewLink })
						await until(
							() =>
								runTab.evaluate<boolean>(`
							document.querySelector('main')?.innerText.includes("This tool request is no longer pending.") &&
							!document.querySelector('textarea[aria-label="Result"]') &&
							document.activeElement?.localName !== "summary"`),
							"the already answered request is read-only when its review link is opened again",
						)
						expect(
							(await owner.automations.runs.list(automation.id)).data.map(({ run }) => run),
						).toEqual([run.run])
					}),
				WORKERD_API_KEY,
			)
		} finally {
			await fixture.close()
		}
	},
)

it.skipIf(!required && !chrome)(
	"keeps a filtered run history and recovers the same run after a lost reply and renewed sign-in",
	{ timeout: 80_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify automation run history in Chrome")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, runWithApi } = yield* makeTestServer
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const runDetails = Promise.withResolvers<void>()
					const retryResponse = Promise.withResolvers<void>()
					try {
						const agent = await owner.agents.create({
							name: "Reading reviewer",
							model: "gpt-4o-mini",
						})
						const replacement = await owner.agents.create({
							name: "New reviewer",
							model: "gpt-4o-mini",
						})
						const workspace = await owner.environments.create({ name: "Reading workspace" })
						const create = async (name: string) =>
							await owner.automations.create(
								{
									name,
									agent: agent.id,
									environment_id: workspace.id,
									initial_events: [
										{
											type: "user.message",
											content: [{ type: "text", text: "Review the reading list." }],
										},
									],
								},
								{ idempotencyKey: name.toLowerCase().replaceAll(" ", "-") },
							)
						const automation = await create("Weekly reading review")
						const other = await create("Unrelated review")
						const run = async (id: string) => {
							const queued = await owner.automations.run(id)
							return owner.automationRuns.retrieve(queued.id)
						}
						const first = await run(automation.id)
						expect(first.status).toBe("started")
						assert.ok(first.session_id)
						const firstSessionId = first.session_id
						await until(async () => {
							const session = await owner.sessions.retrieve(firstSessionId)
							return session.status === "idle" && session.turn === 1
						}, "the first run's saved idle Session")
						const sessionReads: Array<string> = []
						let signedOutProbe = false
						const pendingStatus = Promise.withResolvers<void>()
						await runWithApi(archiveUsedAgent(agent.id, [automation.id, other.id]))
						const failed = await run(automation.id)
						expect(failed).toMatchObject({
							status: "failed",
							session_id: null,
							error: { type: "agent_unavailable" },
						})
						expect((await run(other.id)).status).toBe("failed")
						const paused = await owner.automations.retrieve(automation.id)
						await owner.automations.update(automation.id, {
							revision: paused.revision,
							agent: replacement.id,
						})
						await owner.automations.unpause(automation.id)
						const newest = await run(automation.id)
						expect(newest.status).toBe("started")

						const historyPath = `/automations/${automation.id}`
						const { currentPage, olderCursor } = await until(async () => {
							const currentPage = await owner.automations.runs.list(automation.id, {
								status: "started",
								order: "desc",
								limit: 1,
							})
							const olderCursor = currentPage.next_page
							return currentPage.data[0]?.run === newest.run && olderCursor !== null
								? { currentPage, olderCursor }
								: undefined
						}, "the SDK to read both started runs")
						expect((await currentPage.getNextPage()).data.map(({ run }) => run)).toEqual([
							first.run,
						])
						const runSearch = (status?: string, page?: string) => {
							const search = new URLSearchParams()
							if (status !== undefined) {
								search.set("runs", status)
							}
							if (page !== undefined) {
								search.set("page", page)
							}
							return search.size === 0 ? "" : `?${search}`
						}
						const runPath = (run: number, status?: string, page?: string) =>
							`${historyPath}/runs/${run}${runSearch(status, page)}`
						const sessionPath = (
							session: string | null,
							run: number,
							status?: string,
							page?: string,
						) => `/sessions/${session}?from=${encodeURIComponent(runPath(run, status, page))}`
						const olderRunPath = runPath(first.run, "started", olderCursor)
						const olderHistoryPath = historyPath + runSearch("started", olderCursor)
						const olderSession = sessionPath(first.session_id, first.run, "started", olderCursor)
						const endpoint = `/v1${historyPath}`
						let accepted: { readonly run: number; readonly session_id: string } | undefined
						const runKeys: Array<string | null> = []
						let detailLookups = 0
						let olderPageReads = 0
						let publishNewRun = false
						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (
								request.method === "GET" &&
								url.pathname === `/v1/sessions/${firstSessionId}/events` &&
								url.searchParams.get("limit") === "1" &&
								url.searchParams.getAll("types").includes("session.status_running")
							) {
								sessionReads.push(url.pathname)
								if (sessionReads.length === 3) {
									await pendingStatus.promise
									return new Response(null, { status: 503 })
								}
								if (sessionReads.length === 1) {
									return new Response(null, { status: 503 })
								}
							}
							if (
								signedOutProbe &&
								request.method === "HEAD" &&
								url.pathname === `/v1/sessions/${firstSessionId}/events/stream`
							) {
								signedOutProbe = false
								return new Response(null, { status: 401 })
							}
							if (request.method === "POST" && url.pathname === endpoint + "/run") {
								runKeys.push(request.headers.get("idempotency-key"))
								if (runKeys.length === 2) {
									await retryResponse.promise
									return new Response(null, { status: 401 })
								}
								const response = await apiFetch(request)
								expect(response.status).toBe(201)
								accepted = (await response.clone().json()) as NonNullable<typeof accepted>
								return runKeys.length === 1 ? new Response(null, { status: 503 }) : response
							}
							if (
								request.method === "GET" &&
								accepted !== undefined &&
								url.pathname === endpoint + "/runs/" + accepted.run
							) {
								detailLookups++
								await runDetails.promise
							}
							if (
								request.method === "GET" &&
								(url.pathname === "/v1/automation_runs" || url.pathname === endpoint + "/runs")
							) {
								if (url.searchParams.get("page") === olderCursor) {
									expect(url.pathname).toBe(endpoint + "/runs")
									expect(url.searchParams.get("status")).toBe("started")
									olderPageReads++
								}
								url.searchParams.set("limit", "1")
								const response = await apiFetch(new Request(url, request))
								if (accepted !== undefined && !publishNewRun) {
									const page = (await response.json()) as {
										readonly data: ReadonlyArray<{ readonly run: number }>
										readonly next_page: string | null
									}
									return Response.json({
										...page,
										data: page.data.filter(({ run }) => run !== accepted?.run),
									})
								}
								return response
							}
							return apiFetch(request)
						}
						await withDashboard(dashboardFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { evaluate, send } = browser
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("button")].some(button => {
											if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)}) return false
											button.click()
											return true
										})`),
										label,
									)
								const choose = async (status: string) => {
									expect(
										await evaluate<boolean>(`(() => {
										const filter = document.querySelector('select[aria-label="Run status"]')
										if (!filter) return false
										filter.value = ${JSON.stringify(status)}
										filter.dispatchEvent(new Event("change", { bubbles: true }))
										return true
									})()`),
									).toBe(true)
								}
								const clickLink = (href: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll("main a")].some(link => {
											if (link.getAttribute("href") !== ${JSON.stringify(href)}) return false
											link.click()
											return true
										})`),
										href,
									)
								const returnToRunHistory = async (href: string) => {
									await until(
										() =>
											evaluate<boolean>(`(() => {
												const link = [...document.querySelectorAll('main nav[aria-label="Breadcrumb"] a')]
													.find(node => node.pathname + node.search === ${JSON.stringify(href)})
												link?.focus()
												return !!link && document.activeElement === link
											})()`),
										"the run history breadcrumb is ready for keyboard activation",
									)
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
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
								}
								const openRun = (number: number) =>
									until(
										() =>
											evaluate<boolean>(`location.pathname === ${JSON.stringify(runPath(number))} &&
											document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(`Run #${number}`)} &&
											document.querySelector('[aria-label="Run details"]') !== null`),
										`the durable details for run #${number}`,
									)
								const rows = () =>
									evaluate<
										ReadonlyArray<{
											run: string
											session: string | null
											status: string
											detail: string
										}>
									>(`
									[...document.querySelectorAll('[aria-label="Runs"] tbody tr')].flatMap(row => row.cells.length < 4 ? [] : [{
										run: row.cells[0].textContent.trim(), status: row.cells[2].textContent.trim(),
										detail: row.cells[3].querySelector("span")?.textContent.trim() ?? "", session: row.cells[3].querySelector("a")?.getAttribute("href") ?? null,
									}])`)
								const seeRuns = async (...numbers: ReadonlyArray<number>) => {
									const expected = numbers.map((number) => `#${number}`)
									return until(
										async () => {
											const visible = await rows()
											return JSON.stringify(visible.map(({ run }) => run)) ===
												JSON.stringify(expected)
												? visible
												: undefined
										},
										`visible runs ${expected.join(", ")}`,
									)
								}
								const seeFilter = (status: string, href: string) =>
									until(
										() =>
											evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(href)}
											&& document.querySelector('select[aria-label="Run status"]')?.value === ${JSON.stringify(status)}`),
										`the ${status} run filter at ${href}`,
									)
								await send("Page.navigate", { url: origin + runPath(first.run) })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								assert.ok(first.agent)
								await openRun(first.run)
								expect(
									await evaluate<string | undefined>(`[...document.querySelectorAll('dt')].find(
										label => label.textContent.trim() === "Automation version"
									)?.nextElementSibling?.textContent.trim()`),
								).toBe(`Revision ${automation.revision}`)
								expect(await evaluate<string>("document.title")).toBe(
									`${automation.name} · Run #${first.run} · Checkfu`,
								)
								const seeLinkedStatus = (text: string) =>
									until(
										() =>
											evaluate<boolean>(
												`document.querySelector('[aria-label="Session status"] [role="status"]')?.textContent.trim() === ${JSON.stringify(text)}`,
											),
										"the linked Session status " + text,
									)
								await seeLinkedStatus("Status unavailable")
								await evaluate(`(() => {
									window.runSources = []
									window.EventSource = class extends EventSource {
									 constructor(url, options) {
									  super(url, options)
									  window.runSources.push(this)
									 }
									}
								})()`)
								await click("Refresh status")
								await seeLinkedStatus("Idle")
								expect(sessionReads).toHaveLength(2)
								await until(
									() => evaluate<boolean>("window.runSources.length === 1"),
									"the first live observer",
								)
								signedOutProbe = true
								await evaluate(
									`(()=>{const source=window.runSources[0];source.close();source.dispatchEvent(new Event("error"))})()`,
								)
								await seeLinkedStatus("Status unavailable")
								expect(signedOutProbe).toBe(false)
								await click("Refresh status")
								try {
									await until(() => sessionReads.length === 3, "a held refresh after sign out")
									expect(await evaluate("window.runSources.length")).toBe(1)
								} finally {
									pendingStatus.resolve()
								}
								await until(
									() =>
										evaluate<boolean>(
											`[...document.querySelectorAll("button")].some(button=>button.textContent.trim()==="Refresh status"&&!button.disabled)`,
										),
									"a failed refresh to settle",
								)
								await seeLinkedStatus("Status unavailable")
								expect(await evaluate("window.runSources.length")).toBe(1)
								await click("Refresh status")
								await seeLinkedStatus("Idle")
								await until(
									() => evaluate<boolean>("window.runSources.length === 2"),
									"the resumed live observer",
								)
								await evaluate(`(() => {
									const [old, current] = window.runSources
									const after = Number(new URL(current.url).searchParams.get("after"))
									const emit = (source, type, seq) =>
									 source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify({ type, seq }) }))
									emit(old, "session.status_terminated", after + 2)
									emit(current, "session.status_running", after + 1)
								})()`)
								await seeLinkedStatus("Running")
								expect(await evaluate("window.runSources.length")).toBe(2)
								await returnToRunHistory(historyPath)
								await seeRuns(newest.run)
								expect(await evaluate<string>("document.title")).toBe(
									`${automation.name} · Checkfu`,
								)
								await choose("failed")
								expect(await seeRuns(failed.run)).toEqual([
									{
										run: `#${failed.run}`,
										session: null,
										status: "Failed to start",
										detail: failed.error?.message,
									},
								])
								expect(
									await evaluate<boolean>(
										`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === "Older runs")`,
									),
								).toBe(false)
								await seeFilter("failed", historyPath + runSearch("failed"))
								await clickLink(runPath(failed.run, "failed"))
								await openRun(failed.run)
								expect(
									await evaluate(`document.querySelector('[aria-label="Session status"]')`),
								).toBeNull()
								expect(sessionReads).toHaveLength(4)
								await evaluate("history.back()")
								await seeFilter("failed", historyPath + runSearch("failed"))
								await seeRuns(failed.run)
								await send("Page.navigate", { url: origin + historyPath + runSearch("started") })
								await seeRuns(newest.run)
								await click("Older runs")
								expect(
									(await seeRuns(newest.run, first.run)).map(({ session }) => session),
								).toEqual([sessionPath(newest.session_id, newest.run, "started"), olderSession])
								await clickLink(olderRunPath)
								await openRun(first.run)
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement === document.querySelector('main h1')`,
										),
									"keyboard focus on the run heading",
								)
								expect(
									await evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Run details"] a')]
									.some(link => link.getAttribute("href") === ${JSON.stringify(`/agents/${first.agent.id}?version=${first.agent.version}`)})`),
								).toBe(true)
								expect(
									await evaluate<string>(
										`document.querySelector('[aria-label="Run details"] time').dateTime`,
									),
								).toBe(first.created_at)
								await clickLink(olderSession)
								await until(
									() =>
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(olderSession)} &&
										document.querySelector('[aria-label="Session transcript"]')?.innerText.includes("Review the reading list.")`),
									"the selected older run's Session",
								)
								await send("Page.navigate", { url: origin + olderSession })
								await clickLink(olderRunPath)
								await openRun(first.run)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await returnToRunHistory(olderHistoryPath)
								await seeFilter("started", olderHistoryPath)
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const link = document.activeElement
											return link?.matches('[aria-label="Runs"] a') &&
												link.pathname + link.search === ${JSON.stringify(olderRunPath)} &&
												link.textContent.trim() === ${JSON.stringify(`Run #${first.run}`)} &&
												link.getClientRects().length > 0
											&& [...(link.closest("li")?.querySelectorAll("a") ?? [])]
												.some(session => session.getAttribute("href") === ${JSON.stringify(olderSession)})
										})()`),
									"keyboard focus on the original run card after returning to the older page",
								)
								await send("Emulation.clearDeviceMetricsOverride")
								const readsBeforeRefresh = olderPageReads
								await click("Refresh runs")
								await until(
									() => olderPageReads > readsBeforeRefresh,
									"the older run page to refresh",
								)
								await seeRuns(first.run)
								await clickLink(historyPath + runSearch("started"))
								await seeFilter("started", historyPath + runSearch("started"))
								await seeRuns(newest.run)
								await send("Page.navigate", {
									url: `${origin}/automations/${other.id}/runs/${newest.run}`,
								})
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('main [role="alert"]')
										?.textContent.includes("This run could not be found.")`),
									"the same run number scoped to a different Automation",
								)
								await clickLink(`/automations/${other.id}`)
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main h1')?.textContent === "Unrelated review"`,
										),
									"the parent Automation from a missing run",
								)
								await send("Page.navigate", { url: origin + historyPath })
								await seeRuns(newest.run)
								await choose("failed")
								await seeRuns(failed.run)
								const documentStart = await evaluate<number>("performance.timeOrigin")
								await click("Run now")
								const receipt = await until(() => accepted, "the real queued run receipt")
								await until(
									() => evaluate<boolean>(`document.querySelector('main [role="alert"]') !== null`),
									"a visible failure after the run has already committed",
								)
								await click("Retry run")
								try {
									await until(() => runKeys.length === 2, "the held retry of the original request")
									expect(
										await evaluate<string>(
											`document.querySelector('main button[aria-busy="true"]')?.textContent`,
										),
									).toBe("Retrying run…")
								} finally {
									retryResponse.resolve()
								}
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('main input[name="key"]') === document.activeElement`,
										),
									"the focused sign-in field on the same Automation",
								)
								await seeFilter("failed", historyPath + runSearch("failed"))
								expect(
									await evaluate<boolean>(`(() => {
										const viewport = document.documentElement
										const form = document.querySelector('main input[name="key"]')?.form
										const controls = [...(form?.querySelectorAll('input, button[type="submit"]') ?? [])]
										return viewport.scrollWidth <= viewport.clientWidth && controls.length === 2 && controls.every(control => {
											const { left, right, width } = control.getBoundingClientRect()
											return width > 0 && left >= 0 && right <= viewport.clientWidth
										})
									})()`),
								).toBe(true)
								expect(
									await evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button =>
									button.textContent.trim() === 'Retry run' && button.disabled)`),
								).toBe(true)
								expect(
									await evaluate<number>(
										'fetch("/auth/sign-out",{method:"POST"}).then(reply => reply.status)',
									),
								).toBe(204)
								await send("Input.insertText", { text: TEST_API_KEY })
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.textContent.trim() === 'Retry run'`),
									"focus returned to the explicit Retry run action",
								)
								expect(
									await evaluate<number>(`fetch('/auth/session').then(reply => reply.status)`),
								).toBe(204)
								expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
								await seeFilter("failed", historyPath + runSearch("failed"))
								await send("Emulation.clearDeviceMetricsOverride")
								expect(runKeys).toEqual([expect.any(String), runKeys[0]])
								expect(
									await evaluate<boolean>(`[sessionStorage, localStorage].some(storage =>
										Object.values(storage).some(value => value.includes(${JSON.stringify(runKeys[0])})))`),
								).toBe(false)
								await click("Retry run")
								await until(() => runKeys.length === 3, "a third request after sign-in")
								expect(runKeys).toEqual([expect.any(String), runKeys[0], runKeys[0]])
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('[aria-label="Latest requested run"]')
											?.textContent.includes(${JSON.stringify(`Run #${receipt.run} is queued`)})`),
									"the dashboard acknowledges the committed run while both reads are held",
									10_000,
								)
								expect(accepted).toEqual(receipt)
								expect(receipt.run).toBe(newest.run + 1)
								await until(() => detailLookups > 0, "the exact run lookup")
								runDetails.resolve()
								const requestedSession = sessionPath(receipt.session_id, receipt.run)
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('[aria-label="Latest requested run"] a')
											?.getAttribute("href") === ${JSON.stringify(requestedSession)}`),
									"the exact Session link while the history page is still stale",
								)
								await click("Refresh runs")
								await until(
									() =>
										evaluate<boolean>(`document.querySelector('[aria-label="Runs"]')
											?.textContent.includes("No runs on this page.")`),
									"the stale empty page with older history still available",
								)
								expect((await rows()).map(({ run }) => run)).not.toContain(`#${receipt.run}`)
								publishNewRun = true
								await click("Refresh runs")
								await seeFilter("all", historyPath)
								const [manual] = await seeRuns(newest.run + 1)
								const saved = await owner.automations.runs.retrieve(automation.id, newest.run + 1)
								expect(saved).toMatchObject({ status: "started", trigger: { type: "manual" } })
								expect(saved.session_id).toBe(receipt.session_id)
								const allRuns = await owner.automations.runs.list(automation.id)
								expect(allRuns.data.map(({ run }) => run).sort((a, b) => a - b)).toEqual([
									first.run,
									failed.run,
									newest.run,
									receipt.run,
								])
								expect(manual?.session).toBe(sessionPath(saved.session_id, saved.run))
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const action = document.querySelector('[aria-label="Latest requested run"] a')
											if (action?.getAttribute("href") !== ${JSON.stringify(requestedSession)}) return false
											action.click()
											return true
										})()`),
									"the direct link for the acknowledged run",
								)
								await until(
									() =>
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(requestedSession)} &&
											document.querySelector('[aria-label="Session transcript"]')?.innerText.includes("Review the reading list.")`),
									"the transcript for the exact acknowledged run",
								)
								expect(runKeys).toHaveLength(3)

								await runWithApi(archiveUsedAgent(replacement.id, [automation.id]))
								await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
								await seeRuns(receipt.run)
								await click("Run now")
								const refused = await until(
									() => (accepted?.run !== receipt.run ? accepted : undefined),
									"the second committed run receipt",
								)
								const failureCard = '[aria-label="Latest requested run"]'
								await until(
									() =>
										evaluate<boolean>(`document.querySelector(${JSON.stringify(failureCard)})
										?.textContent.includes(${JSON.stringify(`Run #${refused.run} failed to start.`)})`),
									"the dashboard reports the latest run failure",
								)
								const failure = await owner.automations.runs.retrieve(automation.id, refused.run)
								expect(failure).toMatchObject({
									status: "failed",
									session_id: null,
									error: { type: "agent_unavailable", message: expect.any(String) },
								})
								const reported = await evaluate<{
									readonly text: string
									readonly hasLink: boolean
								}>(`(() => {
									const result = document.querySelector(${JSON.stringify(failureCard)})
									return { text: result.querySelector("span").textContent, hasLink: result.querySelector('a[href^="/sessions/"]') !== null }
								})()`)
								expect(reported).toEqual({
									text: `Run #${refused.run} failed to start. ${failure.error?.message}`,
									hasLink: false,
								})
								const failedHistory = historyPath + runSearch("failed")
								await choose("failed")
								await seeFilter("failed", failedHistory)
								await clickLink(runPath(refused.run, "failed"))
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await openRun(refused.run)
								expect(
									await evaluate<string>(
										`document.querySelector('[aria-label="Run details"] [role="alert"]').textContent`,
									),
								).toContain(failure.error?.message)
								expect(runKeys).toHaveLength(4)
								expect(runKeys[3]).not.toEqual(runKeys[0])

								const page = connectionControls(browser)
								await page.text("Review the selected Agent before running again.")
								expect(await page.link("Review automation")).toBe(origin + failedHistory)
								expect(
									await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
								).toBe(true)
								await page.click("Review automation", "a")
								await seeFilter("failed", failedHistory)
								await send("Emulation.clearDeviceMetricsOverride")
								expect(runKeys).toHaveLength(4)
								const available = await owner.agents.create({
									name: "Available reviewer",
									model: "gpt-4o-mini",
								})
								await click("Edit")
								await page.choose("workspace-agent", available.id)
								await click("Save")
								await until(async () => {
									const updated = await owner.automations.retrieve(automation.id)
									return (
										updated.agent?.id === available.id &&
										updated.agent.version === available.version
									)
								}, "the repaired Automation's saved Agent pin")
								await click("Resume")
								await until(async () => {
									const updated = await owner.automations.retrieve(automation.id)
									return updated.status === "active"
								}, "the repaired Automation is active")
								expect(runKeys).toHaveLength(4)
								await click("Run now")
								const rerun = await until(async () => {
									if (accepted === undefined || accepted.run !== refused.run + 1) {
										return
									}
									const saved = await owner.automations.runs.retrieve(automation.id, accepted.run)
									return saved.status === "started" ? saved : undefined
								}, "a new Run using the repaired Automation")
								expect(rerun.agent).toEqual({ id: available.id, version: available.version })
								assert.ok(rerun.session_id)
								const session = await owner.sessions.retrieve(rerun.session_id)
								expect(session).toMatchObject({
									agent: { id: available.id, version: available.version },
									environment_id: automation.environment_id,
								})
								await clickLink(runPath(rerun.run))
								await openRun(rerun.run)
								const repairedSession = sessionPath(rerun.session_id, rerun.run)
								await clickLink(repairedSession)
								await until(
									() =>
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(repairedSession)} &&
											document.querySelector('[aria-label="Session transcript"]')?.innerText.includes("Review the reading list.")`),
									"the original task in the repaired run's Session",
								)
								expect(await owner.automations.runs.retrieve(automation.id, refused.run)).toEqual(
									failure,
								)
								expect(runKeys).toHaveLength(5)
								expect(runKeys[4]).not.toEqual(runKeys[3])
							}),
						)
					} finally {
						runDetails.resolve()
						retryResponse.resolve()
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"follows a live Automation Session and keeps its original task and reply after edits and later turns",
	{ timeout: 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		assert.ok(chrome)
		const fixture = await startToolPauseFixture(signal)
		const owner = new Checkfu({
			dangerouslyAllowBrowser: true,
			baseURL: fixture.baseUrl,
			apiKey: WORKERD_API_KEY,
		})
		try {
			const { task, result, reply, unavailable } = toolPauseExample
			const automation = await owner.automations.create(
				{
					name: "Find an item in the catalog",
					agent: fixture.agentId,
					environment_id: fixture.environmentId,
					custom_tools: "wait",
					initial_events: [{ type: "user.message", content: [{ type: "text", text: task }] }],
				},
				{ idempotencyKey: "create-catalog-run" },
			)
			const run = await owner.automations.run(automation.id, {
				idempotencyKey: "start-catalog-run",
			})
			assert.ok(run.session_id)
			const session = run.session_id
			const path = `/automations/${automation.id}/runs/${run.run}`
			const filteredRun = `${path}?runs=started`
			let statusReads = 0
			let resultReads = 0
			let repeatedStarts = 0
			let firstRunResponse: Response | undefined
			let returnFirstRunResponse = false
			let replyReadUnavailable = false
			const statusStreams: Array<URLSearchParams> = []
			const replyReads: Array<URLSearchParams> = []
			const taskReads: Array<URLSearchParams> = []
			const forward: typeof fetch = async (input, init) => {
				const request = new Request(input, init)
				const { pathname, search, searchParams } = new URL(request.url)
				if (pathname === `/v1/automations/${automation.id}/run` && request.method === "POST") {
					repeatedStarts += 1
				}
				if (pathname === `/v1/sessions/${session}/events` && searchParams.get("limit") === "1") {
					const types = searchParams.getAll("types")
					if (types.includes("session.status_running") && searchParams.get("order") === "desc") {
						statusReads += 1
					}
					if (
						types.length === 1 &&
						(types[0] === "session.status_running" || types[0] === "user.message")
					) {
						taskReads.push(searchParams)
					}
					if (types.includes("agent.message")) {
						replyReads.push(searchParams)
						if (replyReadUnavailable) {
							replyReadUnavailable = false
							return Response.json(
								{
									error: { type: "upstream_error", message: "Reply read temporarily unavailable." },
								},
								{ status: 503 },
							)
						}
					}
				}
				if (pathname === `/v1/sessions/${session}/events/stream`) {
					statusStreams.push(searchParams)
				}
				if (pathname === `/v1${path}` && request.method === "GET") {
					resultReads += 1
					if (resultReads === 1) {
						return Response.json(
							{
								error: {
									type: "upstream_error",
									message: `Automation run ${run.id} is still starting.`,
								},
							},
							{ status: 503 },
						)
					}
					if (returnFirstRunResponse && firstRunResponse !== undefined) {
						returnFirstRunResponse = false
						return firstRunResponse.clone()
					}
				}
				return fetch(new Request(fixture.baseUrl + pathname + search, request))
			}
			await withDashboard(
				forward,
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { evaluate, send } = browser
						const seeResult = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Automation result"]')?.textContent.trim() === ${JSON.stringify(text)}`,
									),
								"the original Automation result " + text,
								25_000,
							)
						const seeStatus = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Session status"] [role="status"]')?.textContent.trim() === ${JSON.stringify(text)}`,
									),
								"the live Session status " + text,
								25_000,
							)
						const taskReply = '[aria-label="Task reply"]'
						const originalTask = '[aria-label="Original task"]'
						const showTask = async () => {
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const panel = document.querySelector(${JSON.stringify(originalTask)});
										if (!panel) return false;
										if (!panel.open) panel.querySelector('summary').click();
										return true;
									})()`),
								"the Original task disclosure on the Run",
							)
							const text = await until(
								() =>
									evaluate<string>(
										`document.querySelector(${JSON.stringify(originalTask)} + ' [tabindex="0"]')?.textContent`,
									),
								"the exact original task text",
							)
							expect(text).toBe(task)
						}
						await send("Page.addScriptToEvaluateOnNewDocument", {
							source: `Object.defineProperty(navigator, 'clipboard', { value: {
								writeText(text) { window.copiedTaskReply = text; return Promise.resolve() }
							} });`,
						})
						const seeReply = () =>
							until(
								() =>
									evaluate<boolean>(`
									document.querySelector(${JSON.stringify(taskReply)})?.innerText.includes(${JSON.stringify(reply)}) === true
								`),
								"the original task reply on the Run page",
								5000,
							)
						await send("Page.navigate", { url: origin + filteredRun })
						await enterDashboardKey(browser, WORKERD_API_KEY)
						await evaluate("document.querySelector('button[type=submit]').click()")
						await seeStatus("Running")
						await seeResult("Running")
						expect(taskReads).toHaveLength(0)
						await showTask()
						expect(resultReads).toBeGreaterThanOrEqual(2)
						expect(repeatedStarts).toBe(0)
						firstRunResponse = await fetch(`${fixture.baseUrl}/v1${path}`, {
							headers: { authorization: `Bearer ${WORKERD_API_KEY}` },
						})
						expect(await firstRunResponse.clone().json()).toMatchObject({
							first_turn: { status: "running" },
						})
						const page = await evaluate<number>("performance.timeOrigin")
						fixture.requestTool()
						const call = await until(async () => {
							const events = await fixture.listAllEvents(session)
							return events.find(({ type }) => type === "agent.custom_tool_use")
						}, "the saved custom tool request")
						assert.ok(call.tool_use_id)
						await seeStatus("Waiting for input")
						await seeResult("Waiting on you")
						const liveReview =
							await evaluate<string>(`[...document.querySelectorAll('main header a')]
							.find(link => link.textContent.trim() === 'Review tool request')?.href`)
						expect(new URL(liveReview).searchParams.get("review")).toBe(call.tool_use_id)
						expect(
							await evaluate<boolean>(
								`document.querySelector(${JSON.stringify(taskReply)}) === null`,
							),
						).toBe(true)
						expect(replyReads).toHaveLength(0)
						await owner.sessions.events.send(session, {
							events: [
								{
									type: "user.custom_tool_result",
									custom_tool_use_id: call.tool_use_id,
									content: [{ type: "text", text: result }],
								},
							],
						})
						await seeStatus("Running")
						expect(
							await evaluate<boolean>(`[...document.querySelectorAll('main header a')]
							.some(link => link.textContent.trim() === 'Review tool request')`),
						).toBe(false)
						fixture.finishReply()
						await fixture.waitForSession(
							session,
							(state) => state.status === "idle" && state.turn === 1,
						)
						await seeStatus("Idle")
						await seeResult("Completed")
						await seeReply()
						const readsAtCompletion = resultReads
						expect(readsAtCompletion).toBeGreaterThan(1)
						expect(await evaluate<number>("performance.timeOrigin")).toBe(page)
						expect(await evaluate<string>("location.pathname")).toBe(path)
						const events = await fixture.listAllEvents(session)
						expect(events.filter(({ type }) => type === "agent.message")).toMatchObject([
							{ content: [{ text: reply }] },
						])
						const settled = events.find(
							(event) =>
								event.type === "session.status_idle" &&
								event.turn === 1 &&
								event.stop_reason?.type === "end_turn",
						)
						assert.ok(settled)
						const runRead = await owner.automations.runs.retrieve(automation.id, run.run)
						expect(runRead.first_turn).toMatchObject({
							status: "completed",
							event_seq: settled.seq,
						})
						const replyRequest = (query: URLSearchParams) => ({
							page: query.get("page"),
							order: query.get("order"),
							limit: query.get("limit"),
							types: query.getAll("types"),
						})
						const expectedReplyRequest = {
							page: String(settled.seq),
							order: "desc",
							limit: "1",
							types: ["agent.message"],
						}
						expect(replyReads).toHaveLength(1)
						const issue = () =>
							evaluate<string | null>(
								`document.querySelector('[aria-label="Latest turn issue"]')?.textContent.trim() ?? null`,
							)
						expect(await issue()).toBeNull()
						const editedTask = "Use the updated catalog instructions for future runs."
						const latest = await owner.automations.retrieve(automation.id)
						const edited = await owner.automations.update(automation.id, {
							revision: latest.revision,
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: editedTask }] },
							],
						})
						expect(edited.initial_events?.[0]?.content[0]?.text).toBe(editedTask)
						await owner.sessions.events.send(session, {
							events: [{ type: "user.message", content: [{ type: "text", text: unavailable }] }],
						})
						const failedTurn = await until(async () => {
							const { data } = await owner.sessions.events.list(session, { limit: 100 })
							const start = data.find(
								(event) => event.type === "session.status_running" && event.turn === 2,
							)
							const end = data.find(
								(event) => event.type === "session.status_idle" && event.turn === 2,
							)
							return start &&
								end?.type === "session.status_idle" &&
								end.stop_reason.type === "retries_exhausted"
								? data.filter(({ seq }) => start.seq < seq && seq < end.seq)
								: undefined
						}, "the persisted later turn's exhausted retries")
						expect(fixture.calls.some(({ input }) => input === unavailable)).toBe(true)
						await until(
							() => issue().then((text) => text === "Turn 2 · Failed"),
							"the exact later turn issue on the original run page without refreshing",
						)
						await seeStatus("Idle")
						await seeResult("Completed")
						expect(await evaluate<number>("performance.timeOrigin")).toBe(page)
						const firstStart = events.find(
							(event) => event.type === "session.status_running" && event.turn === 1,
						)
						assert.ok(firstStart)
						expect(events.find(({ seq }) => seq === firstStart.seq - 1)).toMatchObject({
							type: "user.message",
							content: [{ text: task }],
						})
						expect(taskReads.map(replyRequest)).toEqual([
							{ page: null, order: "asc", limit: "1", types: ["session.status_running"] },
							{ page: String(firstStart.seq), order: "desc", limit: "1", types: ["user.message"] },
						])
						expect(statusStreams.map((query) => [...query])).toEqual([
							[["after", String(firstStart.seq)]],
						])
						expect(statusReads).toBe(1)
						expect(resultReads).toBe(readsAtCompletion)
						const failure = failedTurn.find(
							(event) =>
								event.type === "session.error" && event.error.retry_status.type === "exhausted",
						)
						assert.ok(failure?.type === "session.error")
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const link = document.querySelector('[aria-label="Latest turn issue"] a');
									if (link?.textContent !== 'Turn 2') return false;
									link.click();
									return true;
								})()`),
							"the link from the Automation issue to the failed turn",
							5000,
						)
						const transcript = `document.querySelector('[aria-label="Session transcript"]')`
						await until(
							() =>
								evaluate<boolean>(`location.pathname === ${JSON.stringify(`/sessions/${session}`)} &&
								${transcript}?.innerText.includes('Turn 2 failed')`),
							"the failed turn in the linked Session transcript",
						)
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const turn = document.querySelector('[aria-label="Turn 2 activity"]');
									return new URLSearchParams(location.search).get('turn') === '2' &&
										turn?.contains(document.activeElement) === true;
								})()`),
							"the failed turn activity opened and focused directly",
						)
						const detail = `Array.from(${transcript}.querySelectorAll('summary'))
							.find((summary) => summary.textContent === 'Error details' &&
								summary.closest('li')?.innerText.includes(${JSON.stringify(failure.error.message)}))`
						expect(
							await evaluate<boolean>(
								`${transcript}.innerText.includes(${JSON.stringify(failure.error.type)})`,
							),
						).toBe(false)
						await evaluate(`(${detail}).click()`)
						expect(
							await evaluate(
								`(${detail}).closest('details[open]')?.querySelector('code').innerText`,
							),
						).toBe(failure.error.type)
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const link = Array.from(document.querySelectorAll('main a'))
										.find((a) => a.getAttribute('href') === ${JSON.stringify(filteredRun)});
									if (!link || link.textContent !== ${JSON.stringify(`Run #${run.run}`)}) return false;
									link.click();
									return true;
								})()`),
							"the return link to the filtered Automation run",
						)
						await until(
							() =>
								evaluate<boolean>(
									`location.pathname + location.search === ${JSON.stringify(filteredRun)}`,
								),
							"the same Run with the original history filter",
						)
						assert.ok(firstRunResponse)
						expect(await firstRunResponse.clone().json()).toMatchObject({
							first_turn: { status: "running", event_seq: firstStart.seq },
						})
						returnFirstRunResponse = true
						await send("Page.navigate", { url: origin + filteredRun })
						await until(() => !returnFirstRunResponse, "the earlier Run reply to reach Chrome")
						await seeStatus("Idle")
						await seeResult("Completed")

						await owner.sessions.events.send(session, {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: toolPauseExample.setup }],
								},
							],
						})
						await fixture.waitForSession(
							session,
							(state) => state.status === "idle" && state.turn === 3,
						)
						await until(
							async () =>
								(await fixture.listAllEvents(session)).some(
									(event) =>
										event.type === "agent.message" &&
										event.seq > settled.seq &&
										event.content?.some(({ text }) => text === toolPauseExample.setupReply),
								),
							"the later successful reply stored in the same Session",
						)
						replyReads.length = 0
						replyReadUnavailable = true
						await send("Page.navigate", { url: origin + filteredRun })
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const panel = document.querySelector(${JSON.stringify(taskReply)});
								const retry = [...panel?.querySelectorAll("button") ?? []].find(
									button => button.textContent.trim() === "Retry reply"
								);
								if (!panel?.innerText.includes("Reply read temporarily unavailable.") || !retry ||
									panel.querySelector('button[aria-label="Copy task reply"]')) return false;
								retry.click();
								return true;
							})()`),
							"the reply read can be retried from the Run page",
						)
						await seeReply()
						await showTask()
						expect(
							await evaluate<boolean>(`
							document.querySelector(${JSON.stringify(taskReply)})?.innerText.includes(${JSON.stringify(toolPauseExample.setupReply)}) === false
						`),
						).toBe(true)
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const button = document.querySelector(${JSON.stringify(taskReply)}).querySelector('button[aria-label="Copy task reply"]')
								if (!button?.getClientRects().length) return false
								button.click()
								return true
							})()`),
							"the original task reply can be copied after the later turn",
						)
						expect(
							await until(
								() => evaluate<string | undefined>("window.copiedTaskReply"),
								"the clipboard text for the original task reply",
							),
						).toBe(reply)
						expect(replyReads.map(replyRequest)).toEqual([
							expectedReplyRequest,
							expectedReplyRequest,
						])

						await send("Emulation.setDeviceMetricsOverride", {
							width: 390,
							height: 844,
							deviceScaleFactor: 1,
							mobile: false,
						})

						await until(
							() =>
								evaluate<boolean>(`(() => {
									const panel = document.querySelector(${JSON.stringify(taskReply)});
									const link = [...panel?.querySelectorAll('a') ?? []]
										.find(item => item.textContent.trim() === 'View turn in session');
									if (!link || window.innerWidth !== 390) return false;
									const copy = panel.querySelector('button[aria-label="Copy task reply"]');
									if (!copy || [link, copy].some(action => {
											const box = action.getBoundingClientRect();
											return box.width <= 0 || box.left < 0 || box.right > innerWidth;
										})) return false;
									link.focus();
									return document.activeElement === link;
								})()`),
							"the original reply links to its turn",
							5000,
						)
						const documentStarted = await evaluate<number>("performance.timeOrigin")
						for (const type of ["keyDown", "keyUp"] as const) {
							await send("Input.dispatchKeyEvent", {
								type,
								key: "Enter",
								code: "Enter",
								...(type === "keyDown" ? { text: "\r" } : {}),
								windowsVirtualKeyCode: 13,
							})
						}
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const params = new URLSearchParams(location.search);
									const turn = document.querySelector('[aria-label="Turn 1 activity"]');
									return location.pathname === ${JSON.stringify(`/sessions/${session}`)} &&
										params.get('from') === ${JSON.stringify(filteredRun)} && params.get('turn') === '1' &&
										${transcript}?.innerText.includes(${JSON.stringify(reply)}) &&
										${transcript}?.innerText.includes(${JSON.stringify(toolPauseExample.setupReply)}) &&
										turn?.contains(document.activeElement) === true;
								})()`),
							"the original turn receives focus even after the later reply",
						)
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const link = [...document.querySelectorAll('aside[aria-label="Session activity and settings"] a')]
										.find(item => item.textContent.trim() === 'Open run');
									if (link?.getAttribute('href') !== ${JSON.stringify(filteredRun)}) return false;
									link.click();
									return true;
								})()`),
							"the Session inspector preserves the original Run history filter",
							5000,
						)
						await seeReply()
						expect(await evaluate<string>("location.pathname + location.search")).toBe(filteredRun)
						expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStarted)
						await send("Emulation.clearDeviceMetricsOverride")

						const other = await owner.automations.create(
							{
								name: "Check for Field Notes",
								agent: fixture.agentId,
								environment_id: fixture.environmentId,
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: unavailable }] },
								],
							},
							{ idempotencyKey: "create-field-notes-run" },
						)
						const failedRun = await owner.automations.run(other.id, {
							idempotencyKey: "start-field-notes-run",
						})
						assert.ok(failedRun.session_id)
						const failedSession = failedRun.session_id
						await fixture.waitForSession(
							failedSession,
							(state) => state.status === "idle" && state.turn === 1,
						)
						const failureEvent = (await fixture.listAllEvents(failedSession)).find(
							(event) => event.type === "session.status_idle" && event.turn === 1,
						)
						assert.ok(failureEvent?.type === "session.status_idle")
						expect(failureEvent.stop_reason?.type).toBe("retries_exhausted")
						await owner.sessions.events.send(failedSession, {
							events: [
								{ type: "user.message", content: [{ type: "text", text: toolPauseExample.setup }] },
							],
						})
						await fixture.waitForSession(
							failedSession,
							(state) => state.status === "idle" && state.turn === 2,
						)
						expect(
							(await fixture.listAllEvents(failedSession)).some(
								(event) =>
									event.type === "agent.message" &&
									event.content?.some(({ text }) => text === toolPauseExample.setupReply),
							),
						).toBe(true)
						const recorded = await owner.automations.runs.retrieve(other.id, failedRun.run)
						expect(recorded.first_turn).toMatchObject({
							status: "failed",
							stop_reason: "retries_exhausted",
							event_seq: failureEvent.seq,
						})
						await send("Page.navigate", { url: `${origin}/automations/${other.id}?runs=started` })
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const row = document.querySelector('[aria-label="Runs"] tbody tr');
								const runLink = row?.querySelector('a');
								if (row?.cells[2]?.textContent.trim() !== 'Failed' || !runLink) return false;
								runLink.click();
								return true;
							})()`),
							"the failed original task in the filtered history after the follow-up succeeded",
						)
						await seeResult("Failed")
						await seeStatus("Idle")
						expect(
							await evaluate<boolean>(
								`document.querySelector(${JSON.stringify(taskReply)}) === null`,
							),
						).toBe(true)
						expect(await issue()).toBeNull()
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const link = [...document.querySelectorAll('main a')].find((item) => item.textContent === 'Show failed turn');
								if (!link || new URL(link.href).searchParams.get('turn') !== '1') return false;
								link.click();
								return true;
							})()`),
							"the result link to the original failed turn",
						)
						await until(
							() =>
								evaluate<boolean>(
									`document.querySelector('[aria-label="Turn 1 activity"]')?.contains(document.activeElement) === true`,
								),
							"activity focused on the original failed turn",
						)
					}),
				WORKERD_API_KEY,
			)
		} finally {
			await owner.close()
			await fixture.close()
		}
	},
)
