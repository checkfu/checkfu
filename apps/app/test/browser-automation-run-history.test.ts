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
	"finds a failed start beyond the newest page and keeps older successful runs scoped to the same automation",
	{ timeout: 80_000, tags: ["acceptance", "browser-automation-run-history"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to verify automation run history in Chrome")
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
						const replacement = await owner.waitForPending(
							await owner.agents.create({ name: "New reviewer", model: "gpt-4o-mini" }),
						)
						const workspace = await owner.waitForPending(
							await owner.environments.create({ name: "Reading workspace" }),
						)
						const create = async (name: string) =>
							owner.waitForPending(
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
								),
							)
						const automation = await create("Weekly reading review")
						const other = await create("Unrelated review")
						const run = async (id: string) => {
							const queued = await owner.automations.run(id)
							return owner.automationRuns.retrieve(queued.id)
						}
						const first = await run(automation.id)
						expect(first.status).toBe("started")
						await owner.waitForPending(await owner.agents.archive(agent.id))
						const failed = await run(automation.id)
						expect(failed).toMatchObject({
							status: "failed",
							session_id: null,
							error: { type: "agent_unavailable" },
						})
						expect((await run(other.id)).status).toBe("failed")
						const paused = await owner.automations.retrieve(automation.id)
						await owner.waitForPending(
							await owner.automations.update(automation.id, {
								revision: paused.revision,
								agent: replacement.id,
							}),
						)
						await owner.waitForPending(await owner.automations.unpause(automation.id))
						const newest = await run(automation.id)
						expect(newest.status).toBe("started")

						const dashboardFetch: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							const url = new URL(request.url)
							if (
								request.method === "GET" &&
								(url.pathname === "/v1/automation_runs" ||
									url.pathname === `/v1/automations/${automation.id}/runs`)
							) {
								url.searchParams.set("limit", "1")
								return apiFetch(new Request(url, request))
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
										detail: row.cells[3].textContent.trim(), session: row.cells[3].querySelector("a")?.getAttribute("href") ?? null,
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
								await send("Page.navigate", { url: `${origin}/automations/${automation.id}` })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await seeRuns(newest.run)
								await choose("failed")
								expect(await seeRuns(failed.run)).toEqual([
									{
										run: `#${failed.run}`,
										session: null,
										status: "Failed",
										detail: failed.error?.message,
									},
								])
								expect(
									await evaluate<boolean>(
										`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === "Older runs")`,
									),
								).toBe(false)
								await choose("started")
								await seeRuns(newest.run)
								await click("Older runs")
								expect(
									(await seeRuns(newest.run, first.run)).map(({ session }) => session),
								).toEqual([`/sessions/${newest.session_id}`, `/sessions/${first.session_id}`])
								await choose("failed")
								await seeRuns(failed.run)
								await click("Run now")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('select[aria-label="Run status"]')?.value === "all"`,
										),
									"returning to all runs after Run now",
								)
								const [manual] = await seeRuns(newest.run + 1)
								const saved = await owner.automations.runs.retrieve(automation.id, newest.run + 1)
								expect(saved).toMatchObject({ status: "started", trigger: { type: "manual" } })
								expect(manual?.session).toBe(`/sessions/${saved.session_id}`)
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
