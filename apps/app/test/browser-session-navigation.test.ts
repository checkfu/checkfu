import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"
import { CredentialId, FileId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"keeps a Session follow-up and recovers its original send after signing in again",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const model = "session-navigation-fixture"
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await owner.agents.create({ name: "Catalog reader", model })
						const environment = await owner.environments.create({ name: "Reading room" })
						const session = await owner.sessions.create({
							agent: agent.id,
							environment_id: environment.id,
							title: "Catalog review",
						})
						const path = `/sessions/${session.id}`
						const prompt = "Which reading room entries changed?"
						const writes: Array<{ key: string; body: unknown; status: number }> = []
						const forward: typeof fetch = async (input, init) => {
							const request = new Request(input, init)
							if (
								request.method !== "POST" ||
								new URL(request.url).pathname !== `/v1${path}/events`
							) {
								return apiFetch(request)
							}
							const key = request.headers.get("idempotency-key")
							assert.ok(key)
							const body: unknown = await request.clone().json()
							const headers = new Headers(request.headers)
							// Expire the retry without letting a background read win the race to sign-in.
							if (writes.length === 1) {
								headers.delete("authorization")
							}
							const response = await apiFetch(new Request(request, { headers }))
							writes.push({ key, body, status: response.status })
							if (writes.length !== 1) {
								return response
							}
							expect(response.ok).toBe(true)
							return Response.json(
								{ error: { type: "upstream_error", message: "The reply was lost." } },
								{ status: 503 },
							)
						}
						const ownMessages = async () =>
							(await owner.sessions.events.list(session.id, { types: ["user.message"] })).data
						await withDashboard(forward, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								await send("Emulation.setDeviceMetricsOverride", {
									width: 390,
									height: 844,
									deviceScaleFactor: 1,
									mobile: false,
								})
								const click = (label: string) =>
									until(
										() =>
											evaluate<boolean>(`[...document.querySelectorAll('main button')].some(button => {
									if (button.disabled || !button.getClientRects().length || button.textContent.trim() !== ${JSON.stringify(label)}) return false
									button.click()
									return true
								})`),
										label,
									)
								await send("Page.navigate", { url: origin + path })
								await enterDashboardKey(browser, TEST_API_KEY)
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(`(() => {
								const composer = document.querySelector('textarea[aria-label="Message"]')
								if (!composer) return false
								composer.focus()
								return composer === document.activeElement
							})()`),
									"the Session composer",
								)
								await send("Input.insertText", { text: prompt })
								expect(await evaluate<string>("document.title")).toBe("Catalog review · Checkfu")
								await click("Send")
								await until(
									() =>
										evaluate<boolean>(
											"document.querySelector('main')?.innerText.includes('The reply was lost.') === true",
										),
									"the lost send response",
								)
								const committed = await until(
									async () => (await ownMessages())[0],
									"the committed message",
								)
								expect(writes).toHaveLength(1)
								const documentStart = await evaluate<number>("performance.timeOrigin")
								await click("Send")
								await until(
									() =>
										evaluate<boolean>(
											`location.pathname === ${JSON.stringify(path)} && !!document.querySelector('main input[name="key"]')`,
										),
									"sign-in in the original Session",
									8000,
								)
								expect(
									await evaluate<boolean>(
										"document.querySelector('[aria-label=Conversation]') === null",
									),
								).toBe(true)
								expect(await evaluate<string>("document.title")).toBe("Sign in · Checkfu")
								const firstWrite = writes[0]
								assert.ok(firstWrite)
								const refusedWrite = { ...firstWrite, status: 401 }
								expect(writes).toEqual([firstWrite, refusedWrite])
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches('main input[name="key"]') === true`,
										),
									"focus on the inline API key field",
								)
								expect(
									await evaluate<string | undefined>(
										`document.getElementById(document.activeElement.getAttribute('aria-describedby'))?.textContent`,
									),
								).toContain("Your draft is still here.")
								expect(
									await evaluate(
										"fetch('/auth/sign-out', { method: 'POST' }).then(response => response.status)",
									),
								).toBe(204)
								await send("Input.insertText", { text: TEST_API_KEY })
								await click("Sign in")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches('textarea[aria-label="Message"]') === true && document.activeElement.value === ${JSON.stringify(prompt)}`,
										),
									"the restored and focused follow-up",
								)
								expect(await evaluate("performance.timeOrigin")).toBe(documentStart)
								expect(writes).toEqual([firstWrite, refusedWrite])
								await until(
									() => evaluate<boolean>('document.title === "Catalog review · Checkfu"'),
									"the Session title to return after sign-in",
								)
								await click("Send")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('textarea[aria-label="Message"]')?.value === ''`,
										),
									"the cleared composer after successful retry",
								)
								expect(writes).toEqual([firstWrite, refusedWrite, firstWrite])
								expect(await ownMessages()).toMatchObject([
									{
										id: committed.id,
										seq: committed.seq,
										content: [{ type: "text", text: prompt }],
									},
								])
								const nextPrompt = "Who reviewed those entries?"
								await send("Input.insertText", { text: nextPrompt })
								await click("Send")
								await until(
									() =>
										evaluate<boolean>(
											`document.querySelector('[aria-label=Conversation]')?.innerText.includes(${JSON.stringify(`Echo: ${nextPrompt}`)}) === true`,
										),
									"the next reply in the live transcript",
								)
								expect(await evaluate("performance.timeOrigin")).toBe(documentStart)
								await send("Emulation.setDeviceMetricsOverride", {
									width: 1280,
									height: 850,
									deviceScaleFactor: 1,
									mobile: false,
								})
								await evaluate(
									`document.querySelector('nav[aria-label="Main"] a[href="/sessions"]').click()`,
								)
								const onList = () =>
									until(
										() =>
											evaluate<boolean>(
												`location.pathname === "/sessions" && [...document.querySelectorAll("main a")].some(a => a.pathname === ${JSON.stringify(path)})`,
											),
										"Session history after leaving the conversation",
									)
								await onList()
								await evaluate(
									`[...document.querySelectorAll("main a")].find(a => a.pathname === ${JSON.stringify(path)}).click()`,
								)
								const composer = `document.querySelector('textarea[aria-label="Message"]')`
								await until(
									() => evaluate<boolean>(`Boolean(${composer} && !${composer}.disabled)`),
									"the reopened composer",
								)
								await evaluate(`${composer}.focus()`)
								const unsent = "One more question"
								await send("Input.insertText", { text: unsent })
								await evaluate(
									`document.querySelector('nav[aria-label="Main"] a[href="/agents"]').click()`,
								)
								await click("Keep editing")
								expect(await evaluate(`${composer}.value`)).toBe(unsent)
								await evaluate("history.back()")
								await click("Discard and leave")
								await onList()
								expect(await ownMessages()).toHaveLength(2)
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

it.skipIf(!required && !chrome)(
	"keeps agent-scoped history in place and returns to the same filtered Session page",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const model = "session-navigation-fixture"
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch, apiRequests } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: TEST_API_KEY,
						fetch: apiFetch,
					})
					const agent = await owner.agents.create({
						name: `Reading list helper ${"x".repeat(140)}`,
						model,
					})
					const environment = await owner.environments.create({ name: "Reading list" })
					const startSession = async (title: string) =>
						await owner.sessions.create({
							agent: agent.id,
							environment_id: environment.id,
							title,
						})
					const riverMaps = await startSession("River Maps")
					for (let index = 1; index <= 24; index++) {
						await startSession(`Reading note ${index}`)
					}
					const fieldNotes = await startSession("Field Notes")
					await withDashboard(apiFetch, (origin) =>
						withChrome(chrome, async (browser) => {
							const { evaluate, send } = browser
							const navigate = (destination: string) =>
								send("Page.navigate", { url: origin + destination })
							const click = (selector: string, label: string) =>
								until(
									() =>
										evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(node => {
								if (node.textContent.trim() !== ${JSON.stringify(label)} || node.disabled) return false
								node.click()
								return true
							})`),
									label,
								)
							const returnToSessions = async (label: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const link = [...document.querySelectorAll('main nav[aria-label="Breadcrumb"] a')]
												.find(node => node.textContent.trim() === ${JSON.stringify(label)})
											link?.focus()
											return !!link && document.activeElement === link
										})()`),
									`the ${label} breadcrumb is ready for keyboard activation`,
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
							const focusOnRiverMaps = () =>
								until(
									() =>
										evaluate<boolean>(`(() => {
											const link = document.activeElement
											return link?.matches('[aria-label="Session results"] a') &&
												link.pathname === ${JSON.stringify("/sessions/" + riverMaps.id)} &&
												link.getClientRects().length > 0
										})()`),
									"keyboard focus on the exact River Maps row after returning",
								)
							const search = async (text: string) => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
											const field = document.querySelector('#session-list-title')
											if (!field) return false
											field.focus()
											field.select()
											return document.activeElement === field
										})()`),
									"the Session title field",
								)
								await send("Input.insertText", { text })
								const displayed = await evaluate<string>(
									`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() =>
										resolve(document.querySelector('#session-list-title').value))))`,
								)
								expect(displayed, "search text survives browser input reconciliation").toBe(text)
								await click("main form[role='search'] button", "Search")
							}
							const beforeList = apiRequests.length
							await navigate("/sessions")
							await enterDashboardKey(browser, TEST_API_KEY)
							await click("button", "Sign in")
							await until(
								() =>
									evaluate<boolean>(`(() => {
							const status = document.querySelector('#session-list-status')
							if (!status) return false
							status.value = 'idle'
							status.dispatchEvent(new Event('change', { bubbles: true }))
							return true
						})()`),
								"the interactive session status filter",
							)
							await until(
								() =>
									evaluate<boolean>(
										`new URLSearchParams(location.search).get('status') === 'idle' && document.querySelector('tbody')?.innerText.includes('Field Notes')`,
									),
								"the filtered first page",
							)
							expect(await evaluate<number>("document.querySelectorAll('tbody tr').length")).toBe(
								25,
							)
							expect(
								apiRequests
									.slice(beforeList)
									.filter(({ url }) => /^\/v1\/agents(?:\/|$)/u.test(new URL(url).pathname)),
							).toEqual([])
							expect(
								await evaluate<string>("document.querySelector('tbody').innerText"),
							).not.toContain("River Maps")
							await click("main nav[aria-label='Pages'] a", "Older")
							await until(
								() =>
									evaluate<boolean>(
										`new URLSearchParams(location.search).has('page') && document.querySelector('tbody')?.innerText.includes('River Maps')`,
									),
								"the filtered older page",
							)
							const list = await evaluate<string>(`location.pathname + location.search`)
							const viewport = (width: number) =>
								send("Emulation.setDeviceMetricsOverride", {
									width,
									height: 850,
									deviceScaleFactor: 1,
									mobile: false,
								})
							await viewport(390)
							const lookup = 'main form[aria-label="Open a session by ID"]'
							const openLookup = async () => {
								await click("main header button", "Open by ID")
								await until(
									() =>
										evaluate<boolean>(`document.activeElement?.getAttribute("name") === "session_id" &&
										document.activeElement.closest(${JSON.stringify(lookup)}) !== null`),
									"keyboard focus in the Session ID field",
								)
							}
							const backToHistory = async () => {
								await click("main a", "Sessions")
								await until(
									() =>
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(list)} &&
										document.querySelector("tbody")?.innerText.includes("River Maps") === true`),
									"the same filtered older page after the ID lookup",
								)
							}
							await openLookup()
							await send("Input.insertText", { text: "../outside" })
							await until(
								() =>
									evaluate<boolean>(`document.querySelector(${JSON.stringify(lookup + ' button[type="submit"]')})?.disabled === true &&
									document.querySelector(${JSON.stringify(lookup)})?.innerText.includes("Enter a valid Session ID.")`),
								"the malformed ID is refused in place",
							)
							await click(lookup + " button", "Cancel")
							await until(
								() =>
									evaluate<boolean>(`document.activeElement?.textContent.trim() === "Open by ID"`),
								"focus returns to the Session lookup button",
							)
							await openLookup()
							const beforeLookup = apiRequests.length
							await send("Input.insertText", { text: " " + fieldNotes.id + " " })
							await click(lookup + " button", "Open session")
							await until(
								() =>
									evaluate<boolean>(`location.pathname === ${JSON.stringify(`/sessions/${fieldNotes.id}`)} &&
									document.querySelector("main h1")?.textContent === "Field Notes"`),
								"the exact Session from a different history page",
							)
							const found = `/v1/sessions/${fieldNotes.id}`
							const lookupReads = () =>
								apiRequests
									.slice(beforeLookup)
									.filter(({ method }) => method === "GET")
									.map(({ url }) => new URL(url).pathname)
							const opened = await until(() => {
								const reads = lookupReads()
								const stream = reads.indexOf(`${found}/events/stream`)
								return stream === -1 ? undefined : reads.slice(0, stream)
							}, "the live stream of the opened Session")
							// Once the stream is live, the page reads the Session again.
							expect(opened.filter((path) => path === found)).toEqual([found])
							expect(lookupReads()).not.toContain("/v1/sessions")
							await backToHistory()
							await openLookup()
							await send("Input.insertText", { text: "sess_missing_reading_list" })
							await click(lookup + " button", "Open session")
							await until(
								() =>
									evaluate<boolean>(`location.pathname === "/sessions/sess_missing_reading_list" &&
									document.querySelector("main h1")?.textContent === "Session not found"`),
								"the unknown ID explains why the Session cannot open",
							)
							await backToHistory()
							expect(
								await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
							).toBe(true)
							await click("tbody a", "River Maps")
							const layout = () =>
								evaluate<{
									summaryBottom: number
									conversationTop: number
									conversationBottom: number
									conversationRight: number
									composerContainsTools: boolean
									inspectorLeft: number
									inspectorTop: number
									overflows: boolean
								} | null>(`(() => {
								const summary = document.querySelector('[aria-label="Session summary"]')
								const conversation = document.querySelector('[aria-label="Conversation"]')
								const inspector = document.querySelector('[aria-label="Session activity and settings"]')
								const composer = document.querySelector('textarea[aria-label="Message"]')
								if (!summary || !conversation || !inspector || !composer) return null
								const form = composer.closest("form")
								if (!form) return null
								const attach = [...form.querySelectorAll("button")].find(button => button.textContent.trim() === "Attach images")
								const send = form.querySelector("button[type=submit]")
								return {
									summaryBottom: summary.getBoundingClientRect().bottom,
									conversationTop: conversation.getBoundingClientRect().top,
									conversationBottom: form.getBoundingClientRect().bottom,
									composerContainsTools: Boolean(attach && send && attach.parentElement === send.parentElement),
									conversationRight: conversation.getBoundingClientRect().right,
									inspectorLeft: inspector.getBoundingClientRect().left,
									inspectorTop: inspector.getBoundingClientRect().top,
									overflows: document.documentElement.scrollWidth > window.innerWidth,
								}
							})()`)
							await viewport(1200)
							const desktop = await until(layout, "the Session summary, conversation and inspector")
							assert.ok(desktop)
							expect(desktop.summaryBottom).toBeLessThan(desktop.conversationTop)
							expect(desktop.conversationRight).toBeLessThan(desktop.inspectorLeft)
							expect(desktop.composerContainsTools).toBe(true)
							expect(desktop.overflows).toBe(false)
							const otherTab = await browser.openTab(origin + `/sessions/${fieldNotes.id}`)
							await until(
								() =>
									otherTab.evaluate<boolean>(
										`document.querySelector("main h1")?.textContent === "Field Notes"`,
									),
								"Field Notes opens in another Chrome tab",
							)
							expect(await otherTab.evaluate<string>("document.title")).toBe(
								"Field Notes · Checkfu",
							)
							expect(await evaluate<string>("document.title")).toBe("River Maps · Checkfu")
							await send("Page.bringToFront")
							await viewport(390)
							const mobile = await until(async () => {
								const boxes = await layout()
								return boxes !== null && boxes.conversationBottom < boxes.inspectorTop
									? boxes
									: undefined
							}, "the conversation and composer before the inspector on a narrow viewport")
							expect(mobile.summaryBottom).toBeLessThan(mobile.conversationTop)
							expect(mobile.composerContainsTools).toBe(true)
							expect(mobile.overflows).toBe(false)
							await click("main button", "Session details")
							await send("Emulation.clearDeviceMetricsOverride")
							await until(
								() =>
									evaluate<boolean>(
										`new URLSearchParams(location.search).get('details') === 'true'`,
									),
								"the open session details",
							)
							const detail = await evaluate<string>(`location.pathname + location.search`)
							await navigate(detail)
							await returnToSessions("Sessions")
							await until(
								() =>
									evaluate<boolean>(
										`location.pathname === '/sessions' && !!document.querySelector('tbody')`,
									),
								"the session list after using the breadcrumb",
							)
							expect(await evaluate<string>(`location.pathname + location.search`)).toBe(list)
							await focusOnRiverMaps()
							expect(
								await evaluate<string>(`document.querySelector('#session-list-status').value`),
							).toBe("idle")
							expect(await evaluate<string>(`document.querySelector('tbody').innerText`)).toContain(
								"River Maps",
							)

							const session = new URL(detail, origin).pathname
							await navigate(
								`${session}?from=${encodeURIComponent("//other.invalid/agents/reading-review?view=sessions")}`,
							)
							await click("main a", "Sessions")
							await until(
								() =>
									evaluate<boolean>(`location.pathname === '/sessions' && location.search === ''`),
								"the default list for an off-site return path",
							)

							const updatedAgent = await owner.agents.update(agent.id, {
								version: agent.version,
								name: "Reading list editor",
							})
							const decoy = await owner.agents.create({ name: "Other helper", model })
							for (const [id, title] of [
								[updatedAgent.id, "Updated reading list"],
								[decoy.id, "Other helper session"],
							] as const) {
								await owner.sessions.create({ agent: id, environment_id: environment.id, title })
							}
							const agentPath = "/agents/" + agent.id
							const scoped = async (version?: number) => {
								await navigate(agentPath + (version === undefined ? "" : "?version=" + version))
								await click('main nav[aria-label="Agent sections"] a', "Sessions")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const search = new URLSearchParams(location.search)
										return location.pathname === ${JSON.stringify(agentPath)} &&
                                                search.get("view") === "sessions" &&
                                                search.get("version") === ${JSON.stringify(version === undefined ? null : String(version))} &&
                                                document.querySelector('nav[aria-label="Agent sections"] [aria-current="page"]')?.textContent.trim() === "Sessions" &&
                                                document.querySelector("main h1")?.textContent.trim() === ${JSON.stringify(version === undefined ? updatedAgent.name : agent.name)}
									})()`),
									"Session history in the saved Agent page",
								)
							}
							await scoped()
							expect(await evaluate<string>("document.title")).toBe(
								`${updatedAgent.name} · Checkfu`,
							)
							const row = (title: string) =>
								until(
									() =>
										evaluate<boolean>(
											`document.querySelector("tbody")?.innerText.includes(${JSON.stringify(title)}) === true`,
										),
									title,
								)
							const agentLinkIn = (title: string) =>
								evaluate<{ label: string; href: string } | null>(`(() => {
									const session = [...document.querySelectorAll("tbody a")].find(link =>
										link.textContent.trim() === ${JSON.stringify(title)})
									const agent = session?.closest("tr")?.querySelector('a[href^="/agents/"]')
									return agent ? { label: agent.textContent.trim(), href: agent.getAttribute("href") } : null
								})()`)
							await row("Updated reading list")
							expect(await agentLinkIn("Updated reading list")).toEqual({
								label: `v${updatedAgent.version}`,
								href: `${agentPath}?version=${updatedAgent.version}`,
							})
							await click("main nav[aria-label='Pages'] a", "Older")
							await row("River Maps")
							expect(await agentLinkIn("River Maps")).toEqual({
								label: `v${agent.version}`,
								href: `${agentPath}?version=${agent.version}`,
							})
							await scoped(agent.version)
							expect(await evaluate<string>("document.title")).toBe(
								`${agent.name} (v${agent.version}) · Checkfu`,
							)
							await row("Field Notes")
							const revisionList = `${agentPath}?version=${agent.version}&view=sessions`
							const idleRevision = {
								agent_id: agent.id,
								agent_version: agent.version,
								statuses: ["idle"],
								limit: 25,
								order: "desc",
							} as const
							const newestIdle = await owner.sessions.list(idleRevision)
							assert.ok(newestIdle.next_page)
							const olderIdle = await owner.sessions.list({
								...idleRevision,
								page: newestIdle.next_page,
							})
							assert.ok(olderIdle.prev_page)
							const idleHistory = revisionList + "&status=idle"
							await navigate(`${idleHistory}&page=${encodeURIComponent(newestIdle.next_page)}`)
							await row("River Maps")
							const beforeNewer = apiRequests.length
							await click("main nav[aria-label='Pages'] a", "Newer")
							await row("Field Notes")
							const adjacent = new URL(await evaluate<string>("location.href"))
							expect(adjacent.pathname).toBe(agentPath)
							expect(Object.fromEntries(adjacent.searchParams)).toEqual({
								version: String(agent.version),
								view: "sessions",
								status: "idle",
								page: olderIdle.prev_page,
							})
							const reads = apiRequests.slice(beforeNewer).flatMap(({ url }) => {
								const request = new URL(url)
								return request.pathname === "/v1/sessions" ? [request.searchParams] : []
							})
							expect(reads.map((params) => Object.fromEntries(params))).toEqual([
								{
									limit: "25",
									order: "desc",
									statuses: "idle",
									requires_action: "false",
									agent_id: agent.id,
									agent_version: String(agent.version),
									page: olderIdle.prev_page,
								},
							])
							await navigate(revisionList)
							await row("Field Notes")
							await click('main nav[aria-label="Agent sections"] a', "Configuration")
							await until(
								() =>
									evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(`${agentPath}?version=${agent.version}`)} &&
                                    document.querySelector("main tbody") === null`),
								"the same read-only Agent revision's configuration",
							)
							await click('main nav[aria-label="Agent sections"] a', "Sessions")
							await row("Field Notes")
							expect(await evaluate<string>("location.pathname + location.search")).toBe(
								revisionList,
							)
							const beforePinnedSearch = apiRequests.length
							await search("river map")
							await row("River Maps")
							const filteredHistory = revisionList + "&title=river+map"
							expect(await evaluate<string>("location.pathname + location.search")).toBe(
								filteredHistory,
							)
							expect(
								apiRequests.slice(beforePinnedSearch).some(({ url }) => {
									const { pathname, searchParams } = new URL(url)
									return (
										pathname === "/v1/sessions" &&
										searchParams.get("title") === "river map" &&
										searchParams.get("agent_id") === agent.id &&
										searchParams.get("agent_version") === String(agent.version) &&
										!searchParams.has("page")
									)
								}),
							).toBe(true)
							await viewport(390)
							expect(
								await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
							).toBe(true)
							await send("Emulation.clearDeviceMetricsOverride")
							await click("tbody a", "River Maps")
							const pinnedAgent = await until(
								() =>
									evaluate<{ label: string; href: string } | null>(`(() => {
										const link = document.querySelector('[aria-label="Session summary"] a[href^="/agents/"]')
										return link ? { label: link.textContent.trim(), href: link.getAttribute("href") } : null
									})()`),
								"the saved Agent in the Session summary",
							)
							expect(pinnedAgent).toEqual({
								label: `${agent.name} v${agent.version}`,
								href: `${agentPath}?version=${agent.version}`,
							})
							const savedSessionPath = await evaluate<string>("location.pathname + location.search")
							await navigate(savedSessionPath)
							await returnToSessions("Agent sessions")
							await row("River Maps")
							await focusOnRiverMaps()
							expect(await evaluate<string>("location.pathname + location.search")).toBe(
								filteredHistory,
							)
							await click('main button[aria-label="Clear title search"]', "Clear")
							await row("Field Notes")
							await click("main nav[aria-label='Pages'] a", "Older")
							await row("River Maps")
							expect(
								await evaluate<boolean>(
									'!![...document.querySelectorAll("main nav a")].find(link => link.textContent.trim() === "Older")',
								),
							).toBe(false)
							await search("reading list")
							const chooseVersion = (version: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
										const field = document.querySelector('#session-version-filter')
										const version = ${JSON.stringify(version)}
										if (!field || ![...field.options].some(option => option.value === version)) return false
										field.focus()
										field.value = version
										field.dispatchEvent(new Event("change", { bubbles: true }))
										return true
									})()`),
									"the Agent version in the Session history filter",
								)
							const beforeVersionFilter = apiRequests.length
							await chooseVersion(String(updatedAgent.version))
							await row("Updated reading list")
							const newRevisionList = `${agentPath}?version=${updatedAgent.version}&view=sessions&title=reading+list`
							expect(await evaluate<string>("location.pathname + location.search")).toBe(
								newRevisionList,
							)
							expect(
								apiRequests.slice(beforeVersionFilter).some(({ url }) => {
									const { pathname, searchParams } = new URL(url)
									return (
										pathname === "/v1/sessions" &&
										searchParams.get("title") === "reading list" &&
										searchParams.get("agent_version") === String(updatedAgent.version) &&
										!searchParams.has("page")
									)
								}),
							).toBe(true)
							await chooseVersion("")
							await until(
								() =>
									evaluate<boolean>(
										`location.pathname + location.search === ${JSON.stringify(agentPath + "?view=sessions&title=reading+list")}`,
									),
								"the unpinned Session history with the same title search",
							)
							await click('main button[aria-label="Clear title search"]', "Clear")
							await row("Updated reading list")
							expect(await evaluate<string>("location.pathname + location.search")).toBe(
								agentPath + "?view=sessions",
							)
							await click("main a", "View all sessions")
							await row("Other helper session")
							expect(await agentLinkIn("Other helper session")).toEqual({
								label: `${decoy.name} v${decoy.version}`,
								href: `/agents/${decoy.id}?version=${decoy.version}`,
							})

							const agentOptions = () =>
								evaluate<Array<{ id: string; label: string }>>(`Array.from(
									document.querySelector('#session-agent-choice')?.options ?? [],
									option => ({ id: option.value, label: option.textContent.trim() })
								)`)
							const retired = await owner.agents.create({ name: "Retired helper", model })
							await owner.agents.archive(retired.id)
							await click("main button", "Filter by agent")
							await until(
								async () => (await agentOptions()).some(({ id }) => id === decoy.id),
								"active agents",
							)
							expect((await agentOptions())[1]?.id).toBe(decoy.id)
							expect((await agentOptions()).some(({ id }) => id === retired.id)).toBe(false)
							await click("main label", "Include archived")
							await until(
								async () => (await agentOptions()).some(({ id }) => id === retired.id),
								"archived agents after opting in",
							)
							for (let index = 1; index <= 23; index++) {
								await owner.agents.create({ name: `Library helper ${index}`, model })
							}
							await owner.agents.archive(agent.id)
							await navigate("/sessions?status=idle&include_archived=true")
							await row("Other helper session")
							await click("main nav[aria-label='Pages'] a", "Older")
							await row("River Maps")
							const startFilter = apiRequests.length
							const chooseAgent = (id: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
											const field = document.querySelector('#session-agent-choice')
											const id = ${JSON.stringify(id)}
											if (!field || ![...field.options].some(option => option.value === id)) return false
											field.focus()
											field.value = id
											field.dispatchEvent(new Event('change', { bubbles: true }))
											return true
										})()`),
									"the selected agent option",
								)
							await click("main button", "Filter by agent")
							await until(
								async () => (await agentOptions()).some(({ id }) => id === decoy.id),
								"the first page of Agent options",
							)
							expect((await agentOptions()).some(({ id }) => id === agent.id)).toBe(false)
							await click("main button", "Load more agents")
							await until(
								async () => (await agentOptions()).some(({ id }) => id === agent.id),
								"the archived Agent from the next page",
							)
							expect((await agentOptions()).find(({ id }) => id === agent.id)?.label).toBe(
								`${updatedAgent.name} (archived)`,
							)
							const agentReads = apiRequests
								.slice(startFilter)
								.map(({ url }) => new URL(url))
								.filter(({ pathname }) => pathname === "/v1/agents")
							expect(
								agentReads.map(({ searchParams }) => searchParams.get("include_archived")),
							).toEqual(["true", "true"])
							expect(agentReads.at(-1)?.searchParams.get("page")).toBeTruthy()
							await chooseAgent(agent.id)
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const query = new URLSearchParams(location.search)
										return query.get('agent') === ${JSON.stringify(agent.id)} &&
											query.get('status') === 'idle' && !query.has('page') &&
											document.activeElement?.textContent.trim() === 'Filter by agent'
									})()`),
								"the applied filter, reset cursor, and restored keyboard focus",
							)
							await row("Updated reading list")
							expect(
								await evaluate<string>("document.querySelector('tbody').innerText"),
							).not.toContain("Other helper session")
							await search("other helper")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('main')?.innerText.includes('No sessions match this title.')`,
									),
								"the empty title search for the selected Agent",
							)
							const beforeClear = apiRequests.length
							await click("main button", "Clear agent filter")
							await row("Other helper session")
							const cleared = new URL(await evaluate<string>("location.href"))
							expect(cleared.pathname).toBe("/sessions")
							expect(Object.fromEntries(cleared.searchParams)).toEqual({
								status: "idle",
								title: "other helper",
								include_archived: "true",
							})
							const clearedRequest = apiRequests.slice(beforeClear).find(({ url }) => {
								const { pathname, searchParams } = new URL(url)
								return (
									pathname === "/v1/sessions" &&
									searchParams.get("title") === "other helper" &&
									!searchParams.has("agent_id")
								)
							})
							assert.ok(clearedRequest)
							expect(Object.fromEntries(new URL(clearedRequest.url).searchParams)).toEqual({
								limit: "25",
								order: "desc",
								statuses: "idle",
								requires_action: "false",
								title: "other helper",
								include_archived: "true",
							})
							expect(
								apiRequests
									.slice(beforeClear)
									.some(({ url }) => new URL(url).pathname === "/v1/agents"),
							).toBe(false)
							await until(
								() =>
									evaluate<boolean>(
										`document.activeElement?.textContent.trim() === 'Filter by agent'`,
									),
								"keyboard focus on the Agent filter after clearing it",
							)
							await click("main form[role='search'] button", "Clear")
							await row("Other helper session")

							await click("main nav[aria-label='Pages'] a", "Older")
							await row("River Maps")
							const beforeSearch = apiRequests.length
							await search("  river map  ")
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const query = new URLSearchParams(location.search)
										return query.get('title') === 'river map' && query.get('status') === 'idle' &&
											!query.has('page')
									})()`),
								"the saved title search with its status filter and reset cursor",
							)
							await until(
								() =>
									apiRequests.slice(beforeSearch).some(({ url }) => {
										const { pathname, searchParams } = new URL(url)
										return (
											pathname === "/v1/sessions" &&
											searchParams.get("title") === "river map" &&
											searchParams.get("statuses") === "idle" &&
											!searchParams.has("page")
										)
									}),
								"the server-side title search",
							)
							// The list keeps its rows until the answer is in, and "River Maps" was one of them.
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const rows = document.querySelector("tbody")?.innerText ?? ""
										return rows.includes("River Maps") && !rows.includes("Reading note")
									})()`),
								"the answered title search",
							)
							expect(await evaluate<number>("document.querySelectorAll('tbody tr').length")).toBe(1)
							await viewport(390)
							const narrowResult = await evaluate<{
								fits: boolean
								overflows: boolean
							}>(`({
								fits: document.querySelector("tbody tr").getBoundingClientRect().bottom <= innerHeight,
								overflows: document.documentElement.scrollWidth > innerWidth,
							})`)
							expect(narrowResult.fits).toBe(true)
							expect(narrowResult.overflows).toBe(false)
							await send("Emulation.clearDeviceMetricsOverride")
							const searchResults = await evaluate<string>("location.pathname + location.search")
							await click("tbody a", "River Maps")
							await click("main a", "Sessions")
							await row("River Maps")
							expect(await evaluate<string>("location.pathname + location.search")).toBe(
								searchResults,
							)
							expect(
								await evaluate<string>("document.querySelector('#session-list-title').value"),
							).toBe("river map")
							await search("unmatched title")
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('main')?.innerText.includes('No sessions match this title.')`,
									),
								"the empty title search",
							)
							await click("main form[role='search'] button", "Clear")
							await row("Other helper session")
							expect(
								Object.fromEntries(new URL(await evaluate<string>("location.href")).searchParams),
							).toEqual({
								status: "idle",
								include_archived: "true",
							})
							expect(await evaluate<string>("document.activeElement.id")).toBe("session-list-title")
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)

it.skipIf(!required && !chrome)(
	"reuses a saved Session workspace in an editable draft with exact mounts and Agent revision",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const model = "reuse-workspace-fixture"
		const server = "https://reading.example/mcp"
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { apiFetch } = yield* makeTestServer.pipe(
						Effect.provideService(IsSupportedAgentModel, (id) => id === model),
					)
					const run = Effect.runPromiseWith(yield* Effect.context<never>())
					yield* Effect.promise(async () => {
						const owner = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const agent = await owner.agents.create({
								name: "Reading list reviewer",
								model,
								system: "Use the pinned reading list.",
								mcp_servers: [{ type: "url", name: "reading", url: server }],
							})
							const environment = await owner.environments.create({
								name: "Reading workspace",
							})
							await owner.environments.create({ name: "Other workspace" })
							const vault = await owner.vaults.create({ display_name: "Reading access" })
							const connection = await owner.vaults.credentials.create(vault.id, {
								display_name: "Reading account",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [server] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: secret("fixture-reading-token"),
								},
							})
							const binding = {
								mcp_server_name: "reading",
								credential_id: CredentialId.make(connection.id),
							}
							const bytes = new TextEncoder().encode("Unread: River Maps")
							const upload = await apiFetch("https://api.test/v1/files?filename=reading.txt", {
								method: "POST",
								headers: {
									authorization: `Bearer ${TEST_API_KEY}`,
									"content-type": "text/plain",
									"content-length": String(bytes.length),
								},
								body: bytes,
							})
							expect(upload.status).toBe(201)
							const file = await run(
								Schema.decodeUnknownEffect(Schema.Struct({ id: FileId }))(await upload.json()),
							)
							const artifact = await owner.artifacts.create({
								name: "Reading notes",
								files: [{ path: "notes.txt", content: "Pinned source notes" }],
							})
							const memory = await owner.memoryStores.create({
								name: "Reading memory",
							})
							const firstMessage = {
								type: "user.message",
								content: [
									{ type: "text", text: "Compare the entries in the reading list.\n" },
									{ type: "text", text: "" },
									{ type: "text", text: "  Keep their original labels." },
								],
							} as const
							const firstTask = firstMessage.content.map(({ text }) => text).join("\n")
							const followup = {
								type: "user.message",
								content: [{ type: "text", text: "Also check which entries are unread." }],
							} as const
							const source = await owner.sessions.create({
								agent: { type: "agent", id: agent.id, version: 1 },
								environment_id: environment.id,
								title: "First reading review",
								initial_events: [firstMessage],
								mcp_server_credentials: [binding],
								model_spend_limit_micro_usd: 26_115,
								resources: [
									{
										type: "file",
										file_id: file.id,
										mount_path: "reading/queue.txt",
									},
									{
										type: "artifact",
										artifact_id: artifact.id,
										version: 1,
										mount_path: "sources",
									},
									{
										type: "memory_store",
										memory_store_id: memory.id,
										access: "read_only",
										instructions: "Use only the reading notes.\n  Keep labels as written.\n",
									},
								],
							})
							const seeSourceTurn = (turn: number) =>
								until(async () => {
									const saved = await owner.sessions.retrieve(source.id)
									return saved.status === "idle" && saved.turn === turn
								}, `source turn ${turn} is saved`)
							await seeSourceTurn(1)
							await owner.sessions.events.send(source.id, { events: [followup] })
							await seeSourceTurn(2)
							const revised = await owner.agents.update(agent.id, {
								version: 1,
								system: "Revised setup.",
								mcp_servers: [],
							})
							await owner.artifacts.versions.create(artifact.id, {
								version: 1,
								files: [{ path: "notes.txt", content: "Newer source notes" }],
							})

							let creates = 0
							let firstMessageReads = 0
							const releaseFirstRead = Promise.withResolvers<void>()
							let failSource = false
							let failAccess = false
							await withDashboard(
								async (input, init) => {
									const request = new Request(input, init)
									const { pathname, searchParams } = new URL(request.url)
									if (failAccess && pathname === "/v1/auth/verify") {
										return Response.json(
											{ error: { type: "service_unavailable", message: "Try again." } },
											{ status: 503, headers: { "x-should-retry": "false" } },
										)
									}
									if (pathname === "/v1/sessions" && request.method === "POST") {
										creates++
									}
									if (
										pathname === `/v1/sessions/${source.id}/events` &&
										request.method === "GET" &&
										searchParams.get("order") === "asc"
									) {
										firstMessageReads++
										if (firstMessageReads === 1) {
											await releaseFirstRead.promise
										}
									}
									if (
										failSource &&
										pathname === "/v1/sessions/" + source.id &&
										request.method === "GET"
									) {
										failSource = false
										return Response.json(
											{
												type: "error",
												error: {
													type: "service_unavailable",
													message: "Workspace temporarily unavailable.",
												},
											},
											{ status: 503 },
										)
									}
									return apiFetch(request)
								},
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const click = (selector: string, label: string) =>
											until(
												() =>
													evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(node => {
											if (node.textContent.trim() !== ${JSON.stringify(label)} || node.disabled) return false;
											node.click();
											return true;
										})`),
												label,
											)
										await send("Page.navigate", { url: origin + "/sessions/" + source.id })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("button", "Sign in")
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('h1')?.textContent === "First reading review"`,
												),
											"the source Session",
										)
										failSource = true
										failAccess = true
										await click("a", "Copy setup")
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('main')?.innerText.includes('Could not verify workspace access.')`,
												),
											"the failed access check",
										)
										expect(creates).toBe(0)
										failAccess = false
										await click("button", "Retry access check")
										await until(
											() =>
												evaluate<boolean>(
													`document.querySelector('[role="alert"]')?.innerText.includes('Workspace temporarily unavailable.')`,
												),
											"the failed source read",
										)
										expect(creates).toBe(0)
										expect(await evaluate<boolean>(`document.querySelector('form') === null`)).toBe(
											true,
										)
										await click("button", "Try again")
										await until(
											() =>
												evaluate<boolean>(
													`[...document.querySelectorAll('button')].some(b => b.textContent === 'Start session' && !b.disabled)`,
												),
											"the reviewed workspace draft",
										)
										const workspacePositions = () =>
											evaluate<{
												agent: number
												environment: number
												taskBeforeWorkspace: boolean
												overflow: boolean
											} | null>(`(() => {
												const field = id => document.getElementById(id)?.getBoundingClientRect()
												const agent = field("workspace-agent")
												const environment = field("workspace-environment")
												const task = field("session-task")
												if (!agent || !environment || !task) return null
												return {
													agent: agent.top,
													environment: environment.top,
													taskBeforeWorkspace: task.bottom < agent.top,
													overflow: document.documentElement.scrollWidth > innerWidth,
												}
											})()`)
										await send("Emulation.setDeviceMetricsOverride", {
											width: 1440,
											height: 900,
											deviceScaleFactor: 1,
											mobile: false,
										})
										const desktop = await until(workspacePositions, "the desktop Workspace choices")
										expect(desktop.agent).toBeCloseTo(desktop.environment)
										expect(desktop.taskBeforeWorkspace).toBe(true)
										expect(desktop.overflow).toBe(false)
										expect(creates).toBe(0)
										expect(
											await evaluate<string>(`document.querySelector('#session-task')?.value`),
										).toBe("")
										expect(
											await evaluate<boolean>(
												`location.search.includes(${JSON.stringify("from_session=" + source.id)})`,
											),
										).toBe(true)
										await until(
											() =>
												evaluate<boolean>(`(() => {
													const options = document.querySelector("#session-options")
													const summary = options?.querySelector("summary")
													if (options?.open !== false || !summary?.textContent.includes("Limit $0.026115")) return false
													summary.click()
													return true
												})()`),
											"the inherited spend limit in the collapsed Session options",
										)
										await until(
											() =>
												evaluate<boolean>(`(() => {
												const title = document.querySelector('#session-title');
												title?.focus();
												return document.activeElement === title;
											})()`),
											"the editable draft title",
										)
										await send("Input.insertText", { text: "Second reading review" })
										await click("button", "Start session")
										const id = await until(
											() =>
												evaluate<string | false>(
													`location.pathname.startsWith('/sessions/sess_') && location.pathname.split('/').at(-1)`,
												),
											"the new Session",
										)
										assert.ok(id)
										expect(id).not.toBe(source.id)
										expect(creates).toBe(1)
										const saved = await owner.sessions.retrieve(id)
										expect(saved).toMatchObject({
											title: "Second reading review",
											agent: { id: agent.id, version: 1 },
											environment_id: environment.id,
											model_spend_limit_micro_usd: 26_115,
											mcp_server_credentials: [{ ...binding, vault_id: vault.id }],
											machine_credentials: [],
											turn: 0,
										})
										expect(saved.resources).toEqual([
											expect.objectContaining({
												type: "file",
												file_id: file.id,
												mount_path: "/mnt/session/uploads/reading/queue.txt",
											}),
											expect.objectContaining({
												type: "artifact",
												artifact_id: artifact.id,
												version: 1,
												mount_path: "/mnt/artifacts/sources",
											}),
											expect.objectContaining({
												type: "memory_store",
												memory_store_id: memory.id,
												access: "read_only",
												instructions: "Use only the reading notes.\n  Keep labels as written.\n",
											}),
										])
										expect((await owner.sessions.retrieve(source.id)).title).toBe(source.title)

										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await send("Page.navigate", { url: origin + "/sessions/" + source.id })
										await click("a", "Copy setup")
										await until(
											() =>
												evaluate<boolean>(`document.querySelector('#session-task')?.value === ""`),
											"the next draft starts with a blank task",
										)
										const phone = await until(workspacePositions, "the phone Workspace choices")
										expect(phone.environment).toBeGreaterThan(phone.agent)
										expect(phone.taskBeforeWorkspace).toBe(true)
										expect(phone.overflow).toBe(false)
										expect(firstMessageReads).toBe(0)
										await click("button", "Use first message")
										try {
											await until(
												() => firstMessageReads === 1,
												"the explicitly requested first message read",
											)
											expect(
												await evaluate<boolean>(`[...document.querySelectorAll('button')]
												.find(button => button.textContent === 'Start session')?.disabled === true`),
											).toBe(true)
											await evaluate(`document.querySelector('#session-task').focus()`)
											await send("Input.insertText", { text: "An unfinished prompt." })
										} finally {
											releaseFirstRead.resolve()
										}
										await until(
											() =>
												evaluate<boolean>(`performance.getEntriesByType('resource').some(entry => {
													const url = new URL(entry.name);
													return url.pathname === ${JSON.stringify(`/v1/sessions/${source.id}/events`)} &&
														url.searchParams.get('order') === 'asc';
												})`),
											"Chrome finishes receiving the delayed first-message response",
										)
										expect(
											await evaluate<string>(`new Promise(resolve => requestAnimationFrame(() =>
											requestAnimationFrame(() => resolve(document.querySelector('#session-task')?.value))))`),
										).toBe("An unfinished prompt.")
										await evaluate(`document.querySelector('#session-task').select()`)
										await send("Input.dispatchKeyEvent", {
											type: "keyDown",
											key: "Backspace",
											code: "Backspace",
											windowsVirtualKeyCode: 8,
										})
										await send("Input.dispatchKeyEvent", {
											type: "keyUp",
											key: "Backspace",
											code: "Backspace",
											windowsVirtualKeyCode: 8,
										})
										await click("button", "Use first message")
										await until(
											() =>
												evaluate<boolean>(`document.activeElement === document.querySelector('#session-task') &&
													document.querySelector('#session-task')?.value === ${JSON.stringify(firstTask)}`),
											"the first message returned as editable text with its exact line breaks",
										)
										expect(firstMessageReads).toBe(2)
										expect(creates).toBe(1)

										await until(
											() =>
												evaluate<boolean>(`(() => {
													const choice = document.querySelector('#session-agent-revision');
													const version = ${JSON.stringify(String(revised.version))};
													if (!choice || ![...choice.options].some(option => option.value === version)) return false;
													choice.value = version;
													choice.dispatchEvent(new Event('change', { bubbles: true }));
													return true;
												})()`),
											"the latest saved Agent revision can be chosen without leaving the draft",
										)
										expect(
											await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
										).toBe(true)
										const chosenAgent = `/agents/${agent.id}?version=${revised.version}`
										await until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('main a')].some(link =>
													link.getAttribute('href') === ${JSON.stringify(chosenAgent)} && link.textContent.includes('v${revised.version}')) &&
													document.querySelector('#session-task')?.value === ${JSON.stringify(firstTask)} &&
													[...document.querySelectorAll('button')].some(button => button.textContent === 'Start session' && !button.disabled)`),
											"the chosen revision and original task stay visible before starting",
										)
										const newest = await owner.agents.update(agent.id, {
											version: revised.version,
											system: "An even newer setup.",
										})
										expect(newest.version).toBeGreaterThan(revised.version)
										expect(creates).toBe(1)
										await click("button", "Start session")
										const retestId = await until(
											() =>
												evaluate<string | false>(
													`location.pathname.startsWith('/sessions/sess_') && location.pathname.split('/').at(-1)`,
												),
											"the new Session for the chosen Agent revision",
										)
										assert.ok(retestId)
										expect(retestId).not.toBe(source.id)
										expect(retestId).not.toBe(id)
										expect(creates).toBe(2)
										const retest = await owner.sessions.retrieve(retestId)
										expect(retest).toMatchObject({
											agent: { id: agent.id, version: revised.version },
											environment_id: environment.id,
											model_spend_limit_micro_usd: 26_115,
											mcp_server_credentials: [],
										})
										const mounts = (resources: typeof saved.resources) =>
											resources.map(
												({ id: _id, created_at: _created, updated_at: _updated, ...mount }) =>
													mount,
											)
										expect(mounts(retest.resources)).toEqual(mounts(source.resources))
										const messages = async (session: string) =>
											(
												await owner.sessions.events.list(session, {
													order: "asc",
													types: ["user.message"],
												})
											).data.map((event) => (event.type === "user.message" ? event.content : null))
										const recorded = await until(async () => {
											const recorded = await messages(retestId)
											return recorded.length > 0 ? recorded : false
										}, "the first message saved to the retest Session")
										expect(recorded).toEqual([firstMessage.content])
										expect(await messages(source.id)).toEqual([
											firstMessage.content,
											followup.content,
										])
									}),
							)
						} finally {
							await owner.close()
						}
					})
				}),
			),
		)
	},
)

it.skipIf(!required && !chrome)(
	"reads full Session and Agent names on a phone and opens the selected Session by keyboard",
	{ timeout: 60_000, tags: ["acceptance"] },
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
					try {
						const agent = await owner.agents.create({
							name: "Reading room collection and inventory assistant for the reference desk",
							model: "gpt-4o-mini",
						})
						const environment = await owner.environments.create({ name: "Reading room" })
						const session = await owner.sessions.create({
							title: "Reading room inventory and notes for the spring review",
							agent: agent.id,
							environment_id: environment.id,
						})
						const list = "/sessions?status=idle"
						const destination = `/sessions/${session.id}?${new URLSearchParams({ from: list })}`
						const revision = `/agents/${agent.id}?version=${agent.version}`
						await withDashboard(apiFetch, (origin) =>
							withChrome(chrome, async (browser) => {
								const { send, evaluate } = browser
								const viewport = (width: number) =>
									send("Emulation.setDeviceMetricsOverride", {
										width,
										height: 844,
										deviceScaleFactor: 1,
										mobile: false,
									})
								const title = `document.querySelector('main table[aria-label="Session results"] a[href="${destination}"]')`
								await viewport(1200)
								await send("Page.navigate", { url: origin + list })
								await enterDashboardKey(browser, TEST_API_KEY)
								await evaluate("document.querySelector('button[type=submit]').click()")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const link = ${title};
										return !!link && getComputedStyle(link.closest("tr")).display === "table-row"
									})()`),
									"the desktop table",
								)
								await viewport(390)
								const row = await evaluate<{
									wrapped: boolean
									complete: boolean
									title: string
									agent: string
									updated: string
									status: string
									turns: string
								} | null>(`(() => {
									const title = ${title}
									const row = title?.closest("tr")
									const agent = row?.querySelector('a[href="${revision}"]')
									if (!title || !row || !agent || getComputedStyle(row).display !== "grid") return null
									const textRects = (element) => {
										const range = document.createRange()
										range.selectNodeContents(element)
										return [...range.getClientRects()]
									}
									const titleLines = textRects(title)
									const viewport = document.documentElement
									const bounds = row.getBoundingClientRect()
									return {
										wrapped: titleLines.length > 1,
										complete: viewport.scrollWidth === viewport.clientWidth &&
											[...titleLines, ...textRects(agent)].every(rect => rect.left >= bounds.left && rect.right <= bounds.right),
										title: title.textContent.trim(),
										agent: agent.textContent.trim(),
										updated: row.querySelector("time")?.dateTime ?? "",
										status: row.innerText.includes("Idle") ? "Idle" : "",
										turns: row.innerText.includes("0 turns") ? "0 turns" : "",
									}
								})()`)
								expect(row).toEqual({
									wrapped: true,
									complete: true,
									title: session.title,
									agent: agent.name + ` v${agent.version}`,
									updated: session.updated_at,
									status: "Idle",
									turns: "0 turns",
								})
								const AxValue = Schema.Struct({ value: Schema.String })
								const { nodes } = Schema.decodeUnknownSync(
									Schema.Struct({
										nodes: Schema.Array(
											Schema.Struct({
												ignored: Schema.Boolean,
												role: Schema.optionalKey(AxValue),
												name: Schema.optionalKey(AxValue),
											}),
										),
									}),
								)(await send("Accessibility.getFullAXTree"))
								const exposed = (role: string, name: string) =>
									nodes.filter(
										(node) =>
											!node.ignored && node.role?.value === role && node.name?.value === name,
									)
								expect(exposed("table", "Session results")).toHaveLength(1)
								expect(exposed("link", session.title ?? "")).toHaveLength(1)
								expect(exposed("columnheader", "Updated")).toHaveLength(1)
								await evaluate(`(${title}).focus()`)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Enter",
									code: "Enter",
									text: "\r",
									windowsVirtualKeyCode: 13,
								})
								await send("Input.dispatchKeyEvent", {
									type: "keyUp",
									key: "Enter",
									code: "Enter",
									windowsVirtualKeyCode: 13,
								})
								const backToList = `main a[href="${list}#session-history-${session.id}"]`
								await until(
									() =>
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(destination)} &&
										document.querySelector("main h1")?.textContent === ${JSON.stringify(session.title)} &&
										!!document.querySelector(${JSON.stringify(backToList)})`),
									"the exact Session with the filtered-list return link",
								)
								await evaluate(`document.querySelector(${JSON.stringify(backToList)}).focus()`)
								await send("Input.dispatchKeyEvent", {
									type: "keyDown",
									key: "Enter",
									code: "Enter",
									text: "\r",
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
										evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(list)} &&
											document.activeElement === (${title})`),
									"the original long Session link regains keyboard focus at phone width",
								)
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
