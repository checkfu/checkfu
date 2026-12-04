import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome).each(["Agent", "Workflow"] as const)(
	"confirms the reviewed %s Automation revision and keeps the exact Run after archival",
	{ timeout: 60_000, tags: ["acceptance", "browser-automation-archive"] },
	async (variant) => {
		assert.ok(chrome)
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
							await owner.agents.create({ name: "Reading reviewer", model: "gpt-4o-mini" }),
						)
						const environment = await owner.waitForPending(
							await owner.environments.create({ name: "Reading workspace" }),
						)
						const task = "Review the reading list."
						const result = "The archived run keeps this workflow result."
						const workflow = variant === "Workflow"
						const automation = await owner.waitForPending(
							await owner.automations.create(
								{
									name: "Scheduled reading review",
									agent: agent.id,
									environment_id: environment.id,
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: task }] },
									],
									schedule: { type: "cron", expression: "0 9 * * 1-5", timezone: "UTC" },
									...(workflow ? { start: "done", nodes: { done: { type: "end", result } } } : {}),
								},
								{ idempotencyKey: "scheduled-reading-archive" },
							),
						)
						expect(automation.upcoming_runs_at.length).toBeGreaterThan(0)
						const queued = await owner.automations.run(automation.id)
						const run = await until(async () => {
							const saved = await owner.automationRuns.retrieve(queued.id)
							const completed = workflow
								? saved.status === "succeeded"
								: saved.first_turn?.status === "completed"
							return completed ? saved : undefined
						}, "the original run to complete")
						if (workflow) {
							expect(run.session_id).toBeNull()
							expect(run.result).toBe(result)
						} else {
							assert.ok(run.session_id)
						}
						const session =
							run.session_id === null ? null : await owner.sessions.retrieve(run.session_id)
						const path = `/automations/${automation.id}`
						const filter = workflow ? "?runs=succeeded" : "?runs=started"
						const archiveRequests: Array<{ revision: string | null; status: number }> = []
						await withDashboard(
							async (input, init) => {
								const request = new Request(input, init)
								const reply = await apiFetch(request)
								const url = new URL(request.url)
								if (request.method === "POST" && url.pathname === "/v1" + path + "/archive") {
									archiveRequests.push({
										revision: url.searchParams.get("revision"),
										status: reply.status,
									})
								}
								return reply
							},
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									await send("Emulation.setDeviceMetricsOverride", {
										width: 390,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
									const see = (text: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.querySelector('main')?.innerText.includes(${JSON.stringify(text)})`,
												),
											text,
										)
									const click = (label: string) =>
										until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
												if (button.matches(':disabled') || !button.getClientRects().length ||
													button.textContent.trim() !== ${JSON.stringify(label)}) return false
												button.click()
												return true
											})`),
											label,
										)
									const focused = (label: string) =>
										until(
											() =>
												evaluate<boolean>(
													`document.activeElement?.textContent.trim() === ${JSON.stringify(label)}`,
												),
											`focus on ${label}`,
										)
									const review = async (name: string, revision: number) => {
										await click("Archive")
										await see(`Archive ${name} (revision ${revision})?`)
										await focused("Cancel")
									}
									await send("Page.navigate", { url: origin + path + filter })
									await enterDashboardKey(browser, TEST_API_KEY)
									await click("Sign in")
									await review(automation.name, automation.revision)
									await see("This stops new runs. Past runs stay available.")
									expect(archiveRequests).toEqual([])
									const layout = await evaluate<{
										viewportWidth: number
										scrollWidth: number
										actions: Array<{ left: number; right: number; width: number }>
									}>(`(() => {
										const viewport = document.documentElement
										return {
											viewportWidth: viewport.clientWidth,
											scrollWidth: viewport.scrollWidth,
											actions: Array.from(document.querySelectorAll("#automation-archive-confirmation button"), button => {
												const { left, right, width } = button.getBoundingClientRect()
												return { left, right, width }
											}),
										}
									})()`)
									expect(layout.scrollWidth).toBeLessThanOrEqual(layout.viewportWidth)
									expect(layout.actions).toHaveLength(2)
									for (const action of layout.actions) {
										expect(action.width).toBeGreaterThan(0)
										expect(action.left).toBeGreaterThanOrEqual(0)
										expect(action.right).toBeLessThanOrEqual(layout.viewportWidth)
									}
									await send("Input.dispatchKeyEvent", {
										type: "keyDown",
										key: "Escape",
										code: "Escape",
									})
									await send("Input.dispatchKeyEvent", {
										type: "keyUp",
										key: "Escape",
										code: "Escape",
									})
									await focused("Archive")
									expect(archiveRequests).toEqual([])
									expect((await owner.automations.retrieve(automation.id)).status).toBe("active")

									await review(automation.name, automation.revision)
									const saved = await owner.waitForPending(
										await owner.automations.update(automation.id, {
											revision: automation.revision,
											name: "Updated reading review",
										}),
									)
									await click("Archive automation")
									await see("This Automation changed. Review the latest revision before archiving.")
									await see(saved.name)
									expect(archiveRequests).toEqual([
										{ revision: String(automation.revision), status: 409 },
									])
									expect(await owner.automations.retrieve(automation.id)).toEqual(saved)

									await review(saved.name, saved.revision)
									await click("Archive automation")
									await see("Archived")
									expect(await evaluate("location.search")).toBe(filter)
									expect(archiveRequests).toHaveLength(2)
									expect(archiveRequests[1]?.revision).toBe(String(saved.revision))
									expect([200, 202]).toContain(archiveRequests[1]?.status)
									const archived = await owner.automations.retrieve(automation.id)
									expect(archived).toMatchObject({ status: "archived", upcoming_runs_at: [] })
									await expect(owner.automations.run(automation.id)).rejects.toMatchObject({
										status: 409,
									})
									expect(await owner.automationRuns.retrieve(queued.id)).toEqual(run)
									if (session !== null) {
										expect(await owner.sessions.retrieve(session.id)).toEqual(session)
									}
									expect(
										(await owner.automations.runs.list(automation.id)).data.map(({ id }) => id),
									).toEqual([run.id])

									const runLink = `${path}/runs/${run.run}${filter}`
									await until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Runs"] a')].some(link => {
											if (!link.getClientRects().length || link.getAttribute('href') !== ${JSON.stringify(runLink)}) return false
											link.click()
											return true
										})`),
										"the archived Automation's saved run link",
									)
									await until(
										() =>
											evaluate<boolean>(
												`location.pathname + location.search === ${JSON.stringify(runLink)}`,
											),
										"the exact Run with its original history filter",
									)
									await see(workflow ? "Succeeded" : "Completed")
									if (workflow) {
										await see(result)
									}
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
