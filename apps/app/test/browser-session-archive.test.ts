import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startToolPauseFixture, toolPauseExample } from "../../api/test/workerd/ToolPauseFixture.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"confirms archiving a waiting Session and reopens the saved transcript from history",
	{ tags: ["acceptance", "browser-session-archive"], timeout: 240_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const fixture = await startToolPauseFixture(signal)
		try {
			const client = new Checkfu({ baseUrl: fixture.baseUrl, apiKey: TEST_API_KEY })
			const name = "Reading list review"
			const session = await client.waitForPending(
				await client.sessions.create({
					agent: fixture.agentId,
					environment_id: fixture.environmentId,
					title: name,
				}),
			)
			const path = `/sessions/${session.id}`
			const message = (text: string) =>
				client.sessions.events.send(session.id, {
					events: [{ type: "user.message", content: [{ type: "text", text }] }],
				})
			await message(toolPauseExample.setup)
			await fixture.waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 1,
			)
			fixture.requestTool()
			await message(toolPauseExample.task)
			await expect
				.poll(() => client.sessions.retrieve(session.id), { timeout: 20_000 })
				.toMatchObject({ requires_action: true })

			let archiveRequests = 0
			const listQueries: Array<URLSearchParams> = []
			const forward: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search, searchParams } = new URL(request.url)
				if (request.method === "POST" && pathname === `/v1${path}/archive`) {
					archiveRequests += 1
				}
				if (request.method === "GET" && pathname === "/v1/sessions") {
					listQueries.push(searchParams)
				}
				return fetch(new Request(fixture.baseUrl + pathname + search, request))
			}
			await withDashboard(
				forward,
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { send, evaluate } = browser
						await send("Emulation.setDeviceMetricsOverride", {
							width: 390,
							height: 844,
							deviceScaleFactor: 1,
							mobile: false,
						})
						const click = (selector: string, label: string) =>
							until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(control => {
										if (control.disabled || !control.getClientRects().length || control.textContent.trim() !== ${JSON.stringify(label)}) return false;
										control.click();
										return true;
									})`),
								label,
							)
						const see = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`document.querySelector('main')?.innerText.includes(${JSON.stringify(text)}) ?? false`,
									),
								text,
							)
						const transcript = (text: string) =>
							until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Session transcript"]')?.innerText.includes(${JSON.stringify(text)}) ?? false`,
									),
								text,
							)
						const archiveReview = '[id="session-archive-confirmation"]'
						await send("Page.navigate", { url: origin + path })
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("main button", "Sign in")
						await transcript(toolPauseExample.setupReply)
						await transcript("Waiting on you")
						await click("main button", "Archive")
						await see("stops any unfinished turn")
						await until(
							() =>
								evaluate<boolean>(
									`document.activeElement?.closest(${JSON.stringify(archiveReview)}) !== null &&
										document.activeElement?.textContent.trim() === 'Cancel'`,
								),
							"focus on Cancel",
						)
						expect(archiveRequests).toBe(0)
						await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" })
						await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" })
						await until(
							() =>
								evaluate<boolean>(
									`!document.querySelector(${JSON.stringify(archiveReview)}) && document.activeElement?.textContent.trim() === 'Archive'`,
								),
							"archive confirmation dismissed and focus restored",
						)
						expect(archiveRequests).toBe(0)
						expect(await client.sessions.retrieve(session.id)).toMatchObject({
							requires_action: true,
							archived_at: null,
						})

						await click("main button", "Archive")
						await click(`${archiveReview} button`, "Archive session")
						await expect
							.poll(() => client.sessions.retrieve(session.id), { timeout: 20_000 })
							.toMatchObject({
								status: "terminated",
								requires_action: false,
								archived_at: expect.any(String),
							})
						expect(archiveRequests).toBe(1)
						await until(
							() =>
								evaluate<boolean>(
									`!document.querySelector(${JSON.stringify(archiveReview)}) && document.querySelector('main')?.innerText.includes('Archived')`,
								),
							"archived status",
						)
						await click("main a", "Sessions")
						await click("main label", "Include archived")
						await until(
							() =>
								evaluate<boolean>(
									`location.search.includes('include_archived=true') && document.querySelector('[aria-label="Session results"]')?.innerText.includes(${JSON.stringify(name)})`,
								),
							"archived session listed in history",
						)
						await click('[aria-label="Session results"] a', name)
						await transcript(toolPauseExample.setupReply)
						expect(await evaluate("location.pathname")).toBe(path)
						expect(await evaluate("new URLSearchParams(location.search).get('from')")).toBe(
							"/sessions?include_archived=true",
						)
						expect(
							await evaluate("document.querySelector('textarea[aria-label=Message]')"),
						).toBeNull()
						expect(archiveRequests).toBe(1)

						const pinnedAgent = `/agents/${fixture.agentId}?version=1`
						await send("Page.navigate", { url: origin + pinnedAgent })
						await click('nav[aria-label="Agent sections"] a', "Sessions")
						await click("main label", "Include archived")
						await click('[aria-label="Session results"] a', name)
						await transcript(toolPauseExample.setupReply)
						const agentHistory = pinnedAgent + "&view=sessions&include_archived=true"
						expect(await evaluate("new URLSearchParams(location.search).get('from')")).toBe(
							agentHistory,
						)
						expect(
							listQueries.some(
								(query) =>
									query.get("agent_id") === fixture.agentId &&
									query.get("agent_version") === "1" &&
									query.get("include_archived") === "true",
							),
						).toBe(true)
						await click("main a", "Agent sessions")
						await until(
							() =>
								evaluate<boolean>(
									`location.pathname + location.search === ${JSON.stringify(agentHistory)} &&
								document.querySelector('[aria-label="Session results"]')?.innerText.includes('Archived')`,
								),
							"the original archived Agent history",
						)
					}),
				TEST_API_KEY,
			)
		} finally {
			await fixture.close()
		}
	},
)
