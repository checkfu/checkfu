import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import { makeTestServer, TEST_API_KEY } from "../../mcp/test/helpers/McpHarness.ts"
import { until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"finds saved messages and inspects the recorded work for each turn as earlier history loads",
	{
		timeout: 75_000,
		tags: ["acceptance"],
	},
	async () => {
		assert.ok(chrome)
		const model = "search-fixture"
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
					const agent = await owner.agents.create({ name: "Reading list helper", model })
					const environment = await owner.environments.create({ name: "Reading list" })
					const session = await owner.sessions.create({
						agent: agent.id,
						environment_id: environment.id,
					})
					const older =
						"Archived note.\n".repeat(60) + "Compare Field Notes [draft] and River Maps."
					const newer = "Prior note.\n".repeat(60) + "Summarize field notes [DRAFT]."
					for (const [index, text] of [older, newer].entries()) {
						await owner.sessions.events.send(session.id, {
							events: [{ type: "user.message", content: [{ type: "text", text }] }],
						})
						await until(
							async () => {
								const current = await owner.sessions.retrieve(session.id)
								return current.status === "idle" && current.turn === index + 1
							},
							`saved turn ${index + 1}`,
						)
					}
					const guidance = ["Stay brief.", "Be precise.", "Use metric units.\nRound totals."]
					await owner.sessions.events.send(session.id, {
						events: [
							{
								type: "system.message",
								content: guidance.map((text) => ({ type: "text", text })),
							},
						],
					})
					const { data } = await owner.sessions.events.list(session.id, { limit: 100 })
					const savedReplies = data
						.filter((event) => event.type === "agent.message")
						.map((event) => event.content.map(({ text }) => text).join(""))
					expect(savedReplies).toEqual([`Echo: ${older}`, `Echo: ${newer}`])
					const turnDuration = (turn: number) => {
						const start = data.find((e) => e.type === "session.status_running" && e.turn === turn)
						const stop = data.find((e) => e.type === "session.status_idle" && e.turn === turn)
						assert.ok(start?.processed_at && stop?.processed_at)
						return `PT${(Date.parse(stop.processed_at) - Date.parse(start.processed_at)) / 1000}S`
					}
					const turnRequest = (turn: number) => {
						const start = data.find((e) => e.type === "session.status_running" && e.turn === turn)
						const stop = data.find((e) => e.type === "session.status_idle" && e.turn === turn)
						assert.ok(start && stop)
						const span = data.find(
							(e) => e.type === "span.model_request_start" && e.seq > start.seq && e.seq < stop.seq,
						)
						assert.ok(span?.type === "span.model_request_start")
						const result = data.find(
							(e) =>
								e.type === "span.model_request_end" &&
								e.model_request_start_id === span.model_request_start_id,
						)
						assert.ok(result?.type === "span.model_request_end")
						return { start: span, end: result }
					}
					const firstRequest = turnRequest(1)
					const secondRequest = turnRequest(2)
					expect(firstRequest.start.id).not.toBe(secondRequest.start.id)
					const lastPrompt = data.find(
						(e) =>
							e.type === "user.message" &&
							JSON.stringify(e.content[0]) === JSON.stringify({ type: "text", text: newer }),
					)
					assert.ok(lastPrompt)
					const limit = data.filter(({ seq }) => seq >= lastPrompt.seq).length
					let latestPageLimit = limit
					let earlierPageLimit = 2
					const olderCursors: Array<string> = []
					const firstEarlier = Promise.withResolvers<void>()
					const dashboardFetch: typeof fetch = (input, init) => {
						const request = new Request(input, init)
						const url = new URL(request.url)
						if (url.pathname !== `/v1/sessions/${session.id}/events` || request.method !== "GET") {
							return apiFetch(request)
						}
						const cursor = url.searchParams.get("page")
						if (cursor !== null) {
							olderCursors.push(cursor)
						}
						url.searchParams.set(
							"limit",
							String(cursor === null ? latestPageLimit : earlierPageLimit),
						)
						const page = new Request(url, request)
						return cursor !== null && olderCursors.length === 1
							? firstEarlier.promise.then(() => apiFetch(page))
							: apiFetch(page)
					}
					await withDashboard(dashboardFetch, (origin) =>
						withChrome(chrome, async ({ send, evaluate, reload }) => {
							await send("Page.addScriptToEvaluateOnNewDocument", {
								source: `Object.defineProperty(navigator, 'clipboard', { value: {
									writeText(text) { window.clipboardText = text; return Promise.resolve() }
								} });`,
							})
							await send("Emulation.setDeviceMetricsOverride", {
								width: 390,
								height: 720,
								deviceScaleFactor: 1,
								mobile: false,
							})
							const selector = "input[aria-label='Find in transcript']"
							const row =
								"document.querySelector('[aria-label=\"Session transcript\"] mark')?.closest('li')"
							const focus = (field: string) =>
								until(
									() =>
										evaluate<boolean>(`(() => {
									const input = document.querySelector(${JSON.stringify(field)})
									if (!input) return false
									input.focus()
									return document.activeElement === input
								})()`),
									field,
								)
							const click = (label: string) =>
								until(
									() =>
										evaluate<boolean>(`Array.from(document.querySelectorAll('button')).some(button => {
									if ((button.getAttribute('aria-label') ?? button.textContent.trim()) !== ${JSON.stringify(label)} || button.disabled) return false
									button.click()
									return true
								})`),
									label,
								)
							const copySelectedReply = async () => {
								await evaluate("delete window.clipboardText")
								await until(
									() =>
										evaluate<boolean>(`(() => {
										const button = ${row}?.querySelector('button[aria-label="Copy reply"]')
										if (!button?.getClientRects().length) return false
											button.click()
											return true
									})()`),
									"Copy reply in the selected transcript row",
								)
								return until(
									() =>
										evaluate<
											string | undefined
										>(`(${row}?.querySelector('button[aria-label="Copied"]')
										&& window.clipboardText) || undefined`),
									"the selected saved reply copied with feedback",
								)
							}
							const openSearch = async () => {
								await click("Find in transcript")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches(${JSON.stringify(selector)})`,
										),
									"focus on the opened transcript search",
								)
							}
							const displayedDuration = (turn: number) =>
								evaluate<string | null>(`(() => {
								const status = [...document.querySelectorAll('[aria-label="Session transcript"] li p')]
									.find(paragraph => paragraph.textContent.startsWith('Turn ${turn} ended'));
								return status?.querySelector('time')?.getAttribute('datetime') ?? null;
							})()`)
							const selected = async (count: string, text: string, speaker: "You" | "Agent") =>
								until(
									() =>
										evaluate<boolean>(`(() => {
									const row = ${row}
									const status = document.querySelector('[aria-label="Conversation"] [role="status"]')
									return status?.textContent === ${JSON.stringify(count)}
										&& row?.querySelector('p')?.textContent === ${JSON.stringify(speaker)}
										&& row?.querySelector('mark')?.parentElement?.textContent === ${JSON.stringify(text)}
								})()`),
									count + " showing " + text,
								)
							const visible = () =>
								until(
									() =>
										evaluate<boolean>(`(() => {
									const mark = ${row}?.querySelector("mark")?.getBoundingClientRect()
									const input = document.querySelector(${JSON.stringify(selector)})
										const toolbar = input?.closest('[role="search"]')?.getBoundingClientRect()
									const field = input?.getBoundingClientRect()
									const canSearch = field && document.elementFromPoint(field.left + 8, field.top + field.height / 2) === input
									const composer = document.querySelector('textarea[aria-label="Message"]')?.closest("form")?.getBoundingClientRect()
									return !!canSearch && !!mark && !!toolbar && !!composer && mark.top >= Math.max(0, toolbar.bottom) && mark.bottom <= Math.min(innerHeight, composer.top)
								})()`),
									"the reachable search input and its visible match above the composer",
								)
							await send("Page.navigate", { url: origin + "/sessions/" + session.id })
							await focus("input[name=key]")
							await send("Input.insertText", { text: TEST_API_KEY })
							await click("Sign in")
							const system = await until(
								() =>
									evaluate<{ text: string; whiteSpace: string } | null>(`(() => {
									const paragraph = Array.from(document.querySelectorAll('[aria-label="Session transcript"] > li > p'))
										.find(node => node.textContent.startsWith(${JSON.stringify(guidance[0])}))
									return paragraph && paragraph.getClientRects().length > 0
										? { text: paragraph.innerText, whiteSpace: getComputedStyle(paragraph).whiteSpace }
										: null
								})()`),
								"the system message in the transcript",
							)
							expect(system).toEqual({ text: guidance.join("\n"), whiteSpace: "pre-wrap" })
							await openSearch()
							await send("Input.insertText", { text: "FIELD NOTES [draft]" })
							await selected("1 of 2 matching messages", newer, "You")
							expect(await displayedDuration(2)).toBe(turnDuration(2))
							expect(await displayedDuration(1)).toBeNull()
							await click("Inspect turn 2")
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const activity = document.querySelector('[aria-label="Turn 2 activity"]')
									return !!activity?.querySelector('details') && !activity.querySelector(':scope > button')
									})()`),
								"the full turn is usable without loading the preceding turn",
							)
							const hide = await until(
								() =>
									evaluate<{ x: number; y: number } | false>(`(() => {
										const button = document.querySelector('button[aria-label="Hide turn 2"]')
										if (!button) return false
										button.scrollIntoView({ block: "center" })
										const rect = button.getBoundingClientRect()
										const x = rect.left + rect.width / 2
										const y = rect.top + rect.height / 2
										return button.contains(document.elementFromPoint(x, y)) && { x, y }
									})()`),
								"the reachable Hide turn action after inspecting a long transcript",
							)
							await send("Input.dispatchMouseEvent", {
								type: "mousePressed",
								button: "left",
								clickCount: 1,
								...hide,
							})
							await send("Input.dispatchMouseEvent", {
								type: "mouseReleased",
								button: "left",
								clickCount: 1,
								...hide,
							})
							await until(
								() =>
									evaluate<boolean>(`!document.querySelector('[aria-label="Turn 2 activity"]')`),
								"the inspected turn to close",
							)
							await visible()
							expect(
								await evaluate<boolean>(
									`document.querySelector('[aria-label="Session transcript"]').textContent.includes(${JSON.stringify(older)})`,
								),
							).toBe(false)
							await click("Next match")
							await selected("2 of 2 matching messages", `Echo: ${newer}`, "Agent")
							await visible()
							expect(await copySelectedReply()).toBe(savedReplies[1])
							expect(olderCursors).toEqual([])
							try {
								await click("Search earlier messages")
								await until(() => olderCursors.length === 1, "the first earlier transcript page")
								await until(
									() =>
										evaluate<boolean>(
											`document.activeElement?.matches(${JSON.stringify(selector)})`,
										),
									"focus stays on the search field while later pages load",
								)
								await click("Stop searching earlier messages")
							} finally {
								firstEarlier.resolve()
							}
							await until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll("button")].some(button =>
									button.textContent === "Load earlier messages" && !button.disabled)`),
								"the current page finished after stopping the search",
							)
							await evaluate(
								`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`,
							)
							expect(olderCursors).toHaveLength(1)
							await click("Search earlier messages")
							await selected("4 of 4 matching messages", `Echo: ${newer}`, "Agent")
							await until(
								() =>
									evaluate<boolean>(`![...document.querySelectorAll("button")].some(button =>
									button.textContent === "Search earlier messages" ||
									button.textContent === "Stop searching earlier messages")`),
								"search completed across the full transcript",
							)
							await visible()
							expect(await displayedDuration(1)).toBe(turnDuration(1))
							expect(await displayedDuration(2)).toBe(turnDuration(2))
							const scannedPages = Math.ceil((data.length - limit) / earlierPageLimit)
							expect(scannedPages).toBeGreaterThan(1)
							expect(olderCursors).toHaveLength(scannedPages)
							expect(new Set(olderCursors).size).toBe(scannedPages)
							await click("Next match")
							await selected("1 of 4 matching messages", older, "You")
							expect(await evaluate<string>(`${row}?.querySelector('mark')?.textContent`)).toBe(
								"Field Notes [draft]",
							)
							await focus(selector)
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Enter",
								code: "Enter",
								modifiers: 8,
								windowsVirtualKeyCode: 13,
							})
							await selected("4 of 4 matching messages", `Echo: ${newer}`, "Agent")
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Escape",
								code: "Escape",
								windowsVirtualKeyCode: 27,
							})
							await until(
								() =>
									evaluate<boolean>(`document.querySelector(${JSON.stringify(selector)}).value === ""
								&& document.querySelector('[aria-label="Session transcript"] mark') === null`),
								"cleared search and highlight",
							)
							await send("Input.insertText", { text: "an absent transcript phrase" })
							await until(
								() =>
									evaluate<boolean>(`document.querySelector('[aria-label="Conversation"] [role="status"]')
										?.textContent === "No matching messages"`),
								"a definite no-match result after searching all pages",
							)
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Escape",
								code: "Escape",
								windowsVirtualKeyCode: 27,
							})
							await until(
								() =>
									evaluate<boolean>('document.body.innerText.includes("No metered requests yet")'),
								"model usage to load alongside the transcript",
							)
							await send("Input.dispatchKeyEvent", {
								type: "keyDown",
								key: "Escape",
								code: "Escape",
								windowsVirtualKeyCode: 27,
							})
							await until(
								() =>
									evaluate<boolean>(
										`document.activeElement?.textContent === "Find in transcript" && document.querySelector(${JSON.stringify(selector)}) === null`,
									),
								"focus back on the transcript search button",
							)
							latestPageLimit = limit - 1
							earlierPageLimit = limit + 1
							await reload()
							await click("Inspect turn 2")
							await until(
								() =>
									evaluate<boolean>(
										`!!document.querySelector('[aria-label="Turn 2 activity"] > button')`,
									),
								"the selected turn offers to load earlier activity",
							)
							expect(olderCursors).toHaveLength(scannedPages)
							await openSearch()
							await send("Input.insertText", { text: "River Maps" })
							await until(
								() =>
									evaluate<boolean>(
										`document.querySelector('[aria-label="Conversation"] [role="status"]')?.textContent === "No matches in loaded messages"`,
									),
								"no match before loading older messages",
							)
							await click("Load earlier activity")
							await selected("1 of 2 matching messages", older, "You")
							await visible()
							await click("Next match")
							await selected("2 of 2 matching messages", `Echo: ${older}`, "Agent")
							expect(await copySelectedReply()).toBe(savedReplies[0])
							expect(olderCursors).toHaveLength(scannedPages + 1)
							const readActivity = async (turn: number) => {
								const region = `[aria-label="Turn ${turn} activity"]`
								return until(
									() =>
										evaluate<{ activity: string; raw: unknown; fits: boolean } | null>(`(() => {
										const activity = document.querySelector(${JSON.stringify(region)})
										const disclosure = [...(activity?.querySelectorAll('summary') ?? [])]
											.find((summary) => summary.textContent === 'Recorded events')?.parentElement
										if (!disclosure || activity.querySelector(':scope > button')) return null
										if (!disclosure.open) disclosure.querySelector('summary').click()
										if (!disclosure.open) return null
										return {
											activity: activity.innerText,
											raw: JSON.parse(disclosure.querySelector('pre').textContent),
											fits: document.documentElement.scrollWidth <= innerWidth,
										}
									})()`),
									`the complete activity for turn ${turn}`,
								)
							}
							const copyActivity = async () => {
								await evaluate("delete window.clipboardText")
								await click("Copy events for model request 1")
								return until(
									() =>
										evaluate(
											`window.clipboardText === undefined ? null : JSON.parse(window.clipboardText)`,
										),
									"the selected request's events on the clipboard",
								)
							}
							const secondActivity = await readActivity(2)
							expect(secondActivity.raw).toEqual(secondRequest)
							expect(await copyActivity()).toEqual(secondRequest)
							expect(secondActivity.activity).toContain(
								`${secondRequest.end.model_usage.input_tokens} input`,
							)
							expect(secondActivity.activity).not.toContain(firstRequest.start.id)
							expect(secondActivity.fits).toBe(true)
							await click("Inspect turn 1")
							const firstActivity = await readActivity(1)
							expect(firstActivity.raw).toEqual(firstRequest)
							expect(await copyActivity()).toEqual(firstRequest)
							expect(firstActivity.activity).toContain(
								`${firstRequest.end.model_usage.output_tokens} output`,
							)
							expect(firstActivity.activity).not.toContain(secondRequest.start.id)
							expect(
								await evaluate(`document.querySelector('[aria-label="Turn 2 activity"]') === null`),
							).toBe(true)

							const draft =
								"Keep my follow-up while I read the latest reply.\n" +
								"Another line.\n".repeat(7) +
								"Last line."
							const reply = `[...document.querySelectorAll('[aria-label="Session transcript"] > li')]
								.find(row => row.textContent.includes(${JSON.stringify(`Echo: ${newer}`)}))`
							const keyboardJump = async () => {
								await until(
									() =>
										evaluate<boolean>(`(() => {
									const button = [...document.querySelectorAll('main form button')]
										.find(button => button.textContent === 'Jump to latest')
									if (!button?.getClientRects().length) return false
									button.focus()
									return document.activeElement === button
								})()`),
									"keyboard focus on Jump to latest in the composer",
								)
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
										evaluate<boolean>(`(() => {
									const reply = ${reply}
									const form = document.querySelector('textarea[aria-label="Message"]')?.form
									const end = reply?.getBoundingClientRect().bottom
									return document.activeElement === reply && end > 0 && end <= form?.getBoundingClientRect().top
								})()`),
									"the latest saved reply focused above the sticky composer",
								)
							}
							// Deliver the click in the same frame as a growing draft, before resize notifications.
							await evaluate(`window.addEventListener("click", () => {
								const field = document.querySelector('textarea[aria-label="Message"]')
								field.value = ${JSON.stringify(draft)}
								field.dispatchEvent(new Event("input", { bubbles: true }))
							}, { capture: true, once: true })`)
							await keyboardJump()
							await evaluate(`(() => {
								const field = document.querySelector('textarea[aria-label="Message"]')
								field.value = ""
								field.dispatchEvent(new Event("input", { bubbles: true }))
							})()`)
							await focus('textarea[aria-label="Message"]')
							await send("Input.insertText", { text: draft })
							await evaluate(
								`document.querySelector('[aria-label="Session transcript"]').scrollIntoView({ block: "start" })`,
							)
							await until(
								() => evaluate<boolean>(`(${reply})?.getBoundingClientRect().top > innerHeight`),
								"the latest reply below the viewport while reading older messages",
							)
							const documentTime = await evaluate<number>("performance.timeOrigin")
							await keyboardJump()
							expect(await evaluate<number>("performance.timeOrigin")).toBe(documentTime)
							expect(
								await evaluate<string>(
									"document.querySelector('textarea[aria-label=\"Message\"]').value",
								),
							).toBe(draft)
							expect(
								(await owner.sessions.events.list(session.id, { types: ["user.message"] })).data,
							).toHaveLength(2)

							await click("Close transcript search")
							await click("Archive")
							await click("Archive session")
							await until(
								() =>
									evaluate<boolean>(`!document.querySelector('textarea[aria-label="Message"]') &&
									document.querySelector('main header')?.innerText.includes('Archived') === true`),
								"the archived transcript without a composer",
							)
							expect((await owner.sessions.retrieve(session.id)).archived_at).toEqual(
								expect.any(String),
							)
							expect(
								await evaluate<number>(`[...document.querySelectorAll("main button")]
									.filter(button => button.textContent.trim() === "Jump to latest").length`),
							).toBe(1)
							await click("Jump to latest")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const reply = ${reply}
									const end = reply?.getBoundingClientRect().bottom
									return document.activeElement === reply && end > 0 && end <= innerHeight
								})()`),
								"the same saved reply focused from the archived Conversation header",
							)

							expect(
								await evaluate<string | null>(
									`document.querySelector('textarea[aria-label="Unsent message"][readonly]')?.value ?? null`,
								),
							).toBe(draft)
							expect(
								await evaluate<boolean>(
									`window.dispatchEvent(new Event("beforeunload", { cancelable: true }))`,
								),
							).toBe(false)
							await click("Discard draft")
							await until(
								() => evaluate<boolean>(`!document.querySelector('[aria-label="Unsent message"]')`),
								"the archived draft to be discarded",
							)

							await evaluate("delete window.clipboardText")
							await click("Copy link to model request 1")
							const copiedLink = await until(
								() => evaluate<string | null>("window.clipboardText ?? null"),
								"the model request link on the clipboard",
							)
							const requestUrl = new URL(copiedLink)
							const requestAnchor = `session-request-${firstRequest.start.seq}`
							expect(requestUrl.origin).toBe(origin)
							expect(requestUrl.pathname).toBe(`/sessions/${session.id}`)
							expect(Object.fromEntries(requestUrl.searchParams)).toEqual({
								turn: "1",
								request: String(firstRequest.start.seq),
							})
							expect(requestUrl.hash).toBe(`#${requestAnchor}`)
							const archivedEvents = await owner.sessions.events.list(session.id, { limit: 100 })
							const recent = archivedEvents.data.filter(({ seq }) => seq > firstRequest.start.seq)
							expect(recent).toContainEqual(
								expect.objectContaining({ type: "session.status_idle", turn: 1 }),
							)
							latestPageLimit = recent.length
							const priorPages = olderCursors.length
							await send("Page.navigate", { url: copiedLink })
							const opened = await until(
								() =>
									evaluate<{ id: string; raw: unknown } | null>(`(() => {
										const item = document.querySelector('[aria-label="Turn 1 activity"] [aria-current="location"]')
										const record = item?.querySelector('details[open] pre')
										if (!record || document.activeElement !== item) return null
										return { id: item.id, raw: JSON.parse(record.textContent) }
									})()`),
								"the exact linked request focused after loading its earlier page",
							)
							expect(olderCursors.length).toBeGreaterThan(priorPages)
							expect(opened).toEqual({ id: requestAnchor, raw: firstRequest })

							requestUrl.searchParams.set("request", String(secondRequest.start.seq))
							requestUrl.hash = `session-request-${secondRequest.start.seq}`
							await send("Page.navigate", { url: requestUrl.href })
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const activity = document.querySelector('[aria-label="Turn 1 activity"]')
										return activity?.innerText.includes('This model request is unavailable in this turn.') &&
											document.querySelector('[aria-current="location"]') === null
									})()`),
								"a request from a different turn reported as unavailable",
							)
						}),
					)
				})
			}).pipe(Effect.scoped),
		)
	},
)
