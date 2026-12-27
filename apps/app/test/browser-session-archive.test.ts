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
	"renames and archives a waiting Session and reopens the saved transcript from history",
	{ tags: ["acceptance"], timeout: 240_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const fixture = await startToolPauseFixture(signal)
		try {
			const client = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: fixture.baseUrl,
				apiKey: TEST_API_KEY,
			})
			const originalTitle = "Reading list review"
			const name = "River Maps availability"
			const session = await client.sessions.create({
				agent: fixture.agentId,
				environment_id: fixture.environmentId,
				title: originalTitle,
				metadata: { collection: "Tomorrow" },
			})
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
			const release = Promise.withResolvers<void>()
			let reopening = false
			let reading = false
			const renameRequests: Array<unknown> = []
			const listQueries: Array<URLSearchParams> = []
			const forward: typeof fetch = async (input, init) => {
				const request = new Request(input, init)
				const { pathname, search, searchParams } = new URL(request.url)
				if (request.method === "GET" && archiveRequests > 0 && pathname === `/v1${path}`) {
					reading = reopening
					await release.promise
				}
				if (reopening && pathname === `/v1${path}/events/stream`) {
					await release.promise
				}
				if (request.method === "POST" && pathname === `/v1${path}`) {
					renameRequests.push(await request.clone().json())
					if (renameRequests.length === 1) {
						return Response.json(
							{
								error: { type: "upstream_error", message: "Could not save the title. Try again." },
							},
							{ status: 503 },
						)
					}
				}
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
						const { send, evaluate, reload } = browser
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
						const sessionRow = '[aria-label="Session results"] a'
						await send("Page.navigate", { url: origin + "/sessions" })
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("main button", "Sign in")
						await click(sessionRow, originalTitle)
						await transcript(toolPauseExample.setupReply)
						await transcript("Waiting on you")
						const beforeRename = await client.sessions.retrieve(session.id)
						const providerCalls = fixture.calls.length
						const activeTitle = (title: string) =>
							until(
								() =>
									evaluate<boolean>(`document.activeElement?.id === 'session-title' &&
									document.activeElement.value === ${JSON.stringify(title)}`),
								"focus and value in the Session title field",
							)
						const key = async (key: "Enter" | "Escape", windowsVirtualKeyCode: number) => {
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key,
								code: key,
								windowsVirtualKeyCode,
								...(key === "Enter" ? { text: "\r" } : {}),
							})
							await send("Input.dispatchKeyEvent", {
								type: "keyUp",
								key,
								code: key,
								windowsVirtualKeyCode,
							})
						}
						const typeTitle = async (title: string) => {
							await evaluate("document.querySelector('#session-title').select()")
							await send("Input.insertText", { text: title })
						}
						const renameClosed = () =>
							until(
								() =>
									evaluate<boolean>(
										"!document.querySelector('#session-title') && document.activeElement?.textContent.trim() === 'Rename'",
									),
								"rename editor closed and focus returned to Rename",
							)
						const renamedHeading = () =>
							until(
								() =>
									evaluate<boolean>(`document.querySelector('main h1')?.textContent === ${JSON.stringify(name)} &&
									document.title === ${JSON.stringify(`Waiting on you: ${name} · Checkfu`)}`),
								"new title in the Session heading and browser tab",
							)
						await click("main button", "Rename")
						await activeTitle(originalTitle)
						await typeTitle("Discard this draft")
						await key("Escape", 27)
						await renameClosed()
						expect(renameRequests).toEqual([])
						await click("main button", "Rename")
						await activeTitle(originalTitle)
						await typeTitle(name)
						await activeTitle(name)
						await key("Enter", 13)
						await see("Could not save the title. Try again.")
						await activeTitle(name)
						expect(await client.sessions.retrieve(session.id)).toMatchObject({
							title: originalTitle,
						})
						await key("Enter", 13)
						await renameClosed()
						await renamedHeading()
						await transcript("Waiting on you")
						expect(renameRequests).toEqual([{ title: name }, { title: name }])
						expect(await client.sessions.retrieve(session.id)).toMatchObject({
							title: name,
							metadata: { collection: "Tomorrow" },
							turn: beforeRename.turn,
							requires_action: true,
						})
						expect(fixture.calls).toHaveLength(providerCalls)
						await click("main a", "Sessions")
						await click(sessionRow, name)
						await renamedHeading()
						await reload()
						await renamedHeading()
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
						await key("Escape", 27)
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
						reopening = true
						try {
							await click(sessionRow, name)
							await until(() => reading, "reopening the archived session")
							expect(
								await evaluate("document.querySelector('textarea[aria-label=Message]')"),
							).toBeNull()
							expect(
								await evaluate<boolean>(
									`[...document.querySelectorAll("main button")].some(button=>["Archive","Rename"].includes(button.textContent.trim()))`,
								),
							).toBe(false)
						} finally {
							release.resolve()
						}
						await transcript(toolPauseExample.setupReply)
						expect(await evaluate("location.pathname")).toBe(path)
						expect(await evaluate("new URLSearchParams(location.search).get('from')")).toBe(
							"/sessions?include_archived=true",
						)
						expect(
							await evaluate("document.querySelector('textarea[aria-label=Message]')"),
						).toBeNull()
						expect(archiveRequests).toBe(1)
						expect(
							await evaluate<boolean>(
								`[...document.querySelectorAll("main button")].some((button) => button.textContent.trim() === "Rename")`,
							),
						).toBe(false)

						const pinnedAgent = `/agents/${fixture.agentId}?version=1`
						await send("Page.navigate", { url: origin + pinnedAgent })
						await click('nav[aria-label="Agent sections"] a', "Sessions")
						await click("main label", "Include archived")
						await click(sessionRow, name)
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
