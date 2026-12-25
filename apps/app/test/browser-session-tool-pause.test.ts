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
	"resumes a live Session from a custom tool result after reloading the dashboard",
	{
		tags: ["acceptance"],
		timeout: 420_000,
	},
	async ({ signal }) => {
		assert.ok(chrome)
		const { task, preamble, result, reply, call } = toolPauseExample
		const fixture = await startToolPauseFixture(signal)
		try {
			const session = await fixture.createSession()
			const quiet = await fixture.createSession()
			const client = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: fixture.baseUrl,
				apiKey: TEST_API_KEY,
			})
			const submissions: Array<{ key: string | null; body: unknown; status: number }> = []
			let pageLinkedHistory = false
			const linkedHistoryPages: Array<string | null> = []
			const forward: typeof fetch = async (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				const target = new URL(pathname + search, fixture.baseUrl)
				if (
					pageLinkedHistory &&
					request.method === "GET" &&
					pathname === `/v1/sessions/${session.id}/events`
				) {
					linkedHistoryPages.push(target.searchParams.get("page"))
					target.searchParams.set("limit", "3")
				}
				const upstream = new Request(target, request)
				if (request.method !== "POST" || pathname !== `/v1/sessions/${session.id}/events`) {
					return fetch(upstream)
				}
				const body = (await upstream.clone().json()) as { events: ReadonlyArray<{ type: string }> }
				const response = await fetch(upstream)
				if (body.events.some(({ type }) => type === "user.custom_tool_result")) {
					submissions.push({
						key: request.headers.get("idempotency-key"),
						body,
						status: response.status,
					})
				}
				return response
			}
			const events = () => fixture.listAllEvents(session.id)
			const replies = async () => (await events()).filter(({ type }) => type === "agent.message")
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
						const sessionTable = '[aria-label="Session results"]'
						const sessionRow = (id: string) =>
							`document.querySelector(${JSON.stringify(sessionTable)})?.querySelector(
								'a[href^="/sessions/${id}"]'
							)?.closest('tr, [role="row"]')`
						const rowShows = (id: string, status: string) =>
							evaluate<boolean>(
								`${sessionRow(id)}?.innerText.includes(${JSON.stringify(status)}) ?? false`,
							)
						const transcript = '[aria-label="Session transcript"]'
						const read = () =>
							evaluate<string>(
								`document.querySelector(${JSON.stringify(transcript)})?.innerText ?? ''`,
							)
						const see = (value: string) => until(async () => (await read()).includes(value), value)
						const click = (label: string) =>
							until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll('button')].some(button => {
									if (button.disabled || (button.getAttribute('aria-label') ?? button.textContent.trim()) !== ${JSON.stringify(label)} || button.getClientRects().length === 0) return false;
									button.click();
									return true;
								})`),
								label,
							)
						const typeInto = async (label: string, value: string) => {
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const field = document.querySelector(${JSON.stringify(`textarea[aria-label="${label}"]`)});
									if (!field || field.disabled || field.getClientRects().length === 0) return false;
									field.focus();
									return document.activeElement === field;
								})()`),
								label,
							)
							await send("Input.insertText", { text: value })
						}
						const reload = async () => {
							const before = await evaluate<number>("performance.timeOrigin")
							await send("Page.reload", { ignoreCache: true })
							await until(
								() => evaluate<boolean>(`performance.timeOrigin !== ${before}`),
								"new page",
							)
						}
						await send("Page.navigate", { url: `${origin}/sessions/${session.id}` })
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						await typeInto("Message", task)
						await click("Send")
						await see(preamble)
						expect(await replies()).toEqual([])
						fixture.requestTool()
						await see("Waiting on you")
						await until(
							async () => !(await read()).includes(preamble),
							"the provisional message to clear",
						)
						const pending = (await events()).find(({ type }) => type === "agent.custom_tool_use")
						assert.ok(pending)
						expect(pending).toMatchObject({ name: call.name, input: call.arguments })
						await send("Page.navigate", { url: `${origin}/sessions` })
						await until(() => rowShows(quiet.id, "Idle"), "the idle Session in history")
						await until(
							() => rowShows(session.id, "Waiting on you"),
							"the waiting Session in history",
						)
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const field = document.getElementById('session-list-status');
									if (!field || ![...field.options].some(option => option.value === 'waiting')) return false;
									field.value = 'waiting';
									field.dispatchEvent(new Event('change', { bubbles: true }));
									return true;
								})()`),
							"the Waiting on you filter",
						)
						await until(
							() =>
								evaluate<boolean>(
									`location.search.includes('status=waiting') && Boolean(${sessionRow(session.id)}) && !(${sessionRow(quiet.id)})`,
								),
							"history narrowed to the waiting Session",
						)
						const waiting = await client.sessions.list({ requires_action: true, limit: 1 })
						expect(waiting.data).toMatchObject([
							{ id: session.id, status: "idle", requires_action: true },
						])
						expect(waiting.next_page).toBeNull()
						expect(
							(await client.sessions.list({ statuses: ["idle"] })).data.map(({ id }) => id),
						).toEqual(expect.arrayContaining([session.id, quiet.id]))
						await evaluate(`${sessionRow(session.id)}.querySelector('a').click()`)
						await until(
							() => evaluate<boolean>(`location.pathname === '/sessions/${session.id}'`),
							"the selected Session",
						)
						await reload()
						await see("Waiting on you")
						expect(await read()).not.toContain(preamble)
						expect(await read()).not.toContain("Turn 1 ended")
						await click("Review tool request")
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const card = document.getElementById("session-tool-${pending.seq}")
								return card?.open && document.activeElement === card.querySelector("summary")
							})()`),
							"focus on the exact committed tool request",
						)
						expect(
							await evaluate<boolean>(`(() => {
								const send = [...document.querySelectorAll("#session-tool-${pending.seq} button")]
									.find(button => button.textContent.trim() === "Send result")
								const { left, top, width, height } = send.getBoundingClientRect()
								return document.elementFromPoint(left + width / 2, top + height / 2) === send
							})()`),
						).toBe(true)
						await typeInto("Result", result)
						const path = await evaluate<string>("location.pathname + location.search")
						const documentStart = await evaluate<number>("performance.timeOrigin")
						expect(
							await evaluate<number>(
								"fetch('/auth/sign-out', { method: 'POST' }).then(response => response.status)",
							),
						).toBe(204)
						await click("Send result")
						await until(
							() =>
								evaluate<boolean>(`location.pathname + location.search === ${JSON.stringify(path)} &&
							document.querySelector('main h2')?.textContent === 'Sign in to continue' &&
							document.querySelector('main form')?.textContent.includes('Your tool response is still here.') === true`),
							"sign-in inside the Session with its tool response draft",
						)
						expect(submissions).toHaveLength(1)
						expect(submissions[0]).toMatchObject({ key: expect.any(String), status: 401 })
						expect(
							(await events()).filter(({ type }) => type === "user.custom_tool_result"),
						).toEqual([])
						await until(
							() =>
								evaluate<boolean>(
									`document.activeElement?.matches('main input[name="key"]') === true`,
								),
							"focus in the inline sign-in form",
						)
						await send("Input.insertText", { text: TEST_API_KEY })
						await click("Sign in")
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const field = document.querySelector('textarea[aria-label="Result"]');
								return location.pathname + location.search === ${JSON.stringify(path)} &&
									field?.value === ${JSON.stringify(result)} &&
									document.activeElement === field.closest('details')?.querySelector('summary') &&
									[...field.form.elements].some(button => button.textContent === 'Send result' && !button.disabled);
							})()`),
							"the original tool response ready to resubmit after sign-in",
						)
						expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
						expect(submissions).toHaveLength(1)
						await click("Send result")
						await see(reply)
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const card = document.getElementById("session-tool-${pending.seq}")
									return card?.open &&
										card.innerText.toLowerCase().includes("your application answered") &&
										[...card.querySelectorAll("pre")].some(pre =>
											pre.getClientRects().length > 0 && pre.textContent === ${JSON.stringify(result)})
								})()`),
							"the saved response visible on its original request",
						)
						expect(
							await evaluate<boolean>(
								`document.activeElement === document.querySelector("#session-tool-${pending.seq} > summary")`,
							),
						).toBe(true)
						expect(
							await evaluate<boolean>(`[...document.querySelectorAll("button")].some(
							button => button.textContent.trim() === "Review tool request"
						)`),
						).toBe(false)
						expect(submissions.map(({ key, body }) => ({ key, body }))).toEqual([
							{ key: submissions[0]?.key, body: submissions[0]?.body },
							{ key: submissions[0]?.key, body: submissions[0]?.body },
						])
						expect(await replies()).toEqual([])
						await expect
							.poll(() => client.sessions.retrieve(session.id), { timeout: 20_000 })
							.toMatchObject({ status: "running", requires_action: false })
						await expect
							.poll(async () => (await client.sessions.list({ requires_action: true })).data, {
								timeout: 20_000,
							})
							.toEqual([])
						fixture.finishReply()
						await expect
							.poll(
								async () => {
									const committed = await events()
									return {
										replies: committed.filter(({ type }) => type === "agent.message"),
										accepted: committed.filter(({ type }) => type === "user.custom_tool_result"),
										stop: committed.findLast(({ type }) => type === "session.status_idle")
											?.stop_reason?.type,
									}
								},
								{ timeout: 20_000 },
							)
							.toMatchObject({
								replies: [{ content: [{ text: reply }] }],
								accepted: [
									{ custom_tool_use_id: pending?.tool_use_id, content: [{ text: result }] },
								],
								stop: "end_turn",
							})
						await fixture.waitForSession(
							session.id,
							(state) => state.status === "idle" && state.turn === 1,
						)
						expect(
							fixture.calls.map(({ step, input, tool_results }) => ({ step, input, tool_results })),
						).toMatchObject([
							{ step: 1, input: task, tool_results: [] },
							{
								step: 2,
								input: task,
								tool_results: [{ ...call, text: result, is_error: false }],
							},
						])
						await reload()
						await see(reply)
						await see("Turn 1 ended")
						const saved = await read()
						expect(saved.split(reply)).toHaveLength(2)
						expect(saved.split("Turn 1 ended")).toHaveLength(2)
						expect(saved).not.toContain(preamble)
						expect(saved).not.toContain("Waiting on you")
						const { data: committed } = await client.sessions.events.list(session.id, {
							limit: 100,
						})
						const [started, resumed] = committed
							.filter((event) => event.type === "session.status_running" && event.turn === 1)
							.toSorted((left, right) => left.seq - right.seq)
						const finished = committed.find(
							(event) =>
								event.type === "session.status_idle" &&
								event.turn === 1 &&
								event.stop_reason.type === "end_turn",
						)
						assert.ok(started?.processed_at && resumed?.processed_at && finished?.processed_at)
						expect(Date.parse(resumed.processed_at)).toBeGreaterThan(
							Date.parse(started.processed_at),
						)
						const duration = Date.parse(finished.processed_at) - Date.parse(started.processed_at)
						expect(
							await evaluate(
								`[...document.querySelectorAll(${JSON.stringify(`${transcript} time`)})]
									.find((element) => element.parentElement.textContent.startsWith('Turn 1 ended'))
									?.getAttribute('datetime')`,
							),
						).toBe(`PT${duration / 1000}S`)
						const recorded = committed
							.toSorted((a, b) => a.seq - b.seq)
							.flatMap((start) => {
								if (start.type !== "span.model_request_start") {
									return []
								}
								const end = committed.find(
									(event) =>
										event.type === "span.model_request_end" &&
										event.model_request_start_id === start.model_request_start_id,
								)
								assert.ok(end)
								return [{ start, end }]
							})
						expect(recorded).toHaveLength(2)
						await click("Inspect turn 1")
						const requests = await until(async () => {
							const spans = await evaluate<
								Array<unknown>
							>(`[...document.querySelectorAll('[aria-label="Turn 1 activity"] summary')]
								.filter((summary) => summary.textContent === 'Recorded events')
								.map((summary) => JSON.parse(summary.parentElement.querySelector('pre').textContent))`)
							return spans.length === 0 ? null : spans
						}, "recorded activity before and after the tool pause")
						expect(requests).toEqual(recorded)
						const [toolRequest, replyRequest] = recorded
						assert.ok(toolRequest && replyRequest)
						const tool = committed.find(
							(event) =>
								event.type === "agent.custom_tool_use" &&
								event.seq > toolRequest.start.seq &&
								event.seq < toolRequest.end.seq,
						)
						const message = committed.find(
							(event) =>
								event.type === "agent.message" &&
								event.seq > replyRequest.start.seq &&
								event.seq < replyRequest.end.seq,
						)
						assert.ok(tool?.type === "agent.custom_tool_use" && message?.type === "agent.message")
						const savedOutput = (request: number) =>
							until(
								() =>
									evaluate<{
										name: string | null
										input: unknown
										reply: string | null
									} | null>(`(() => {
								const item = document.querySelector('[aria-label="Turn 1 activity"] [aria-label="Model request ${request}"]');
								const summary = [...(item?.querySelectorAll('summary') ?? [])].find((entry) => entry.textContent === 'Saved output');
								if (!summary) return null;
								if (!summary.parentElement.open) summary.click();
								const section = summary.parentElement;
								const input = section.querySelector('[aria-label="Tool input"]');
								return {
									name: section.querySelector('[aria-label="Tool name"]')?.textContent ?? null,
									input: input ? JSON.parse(input.textContent) : null,
									reply: section.querySelector('[aria-label="Saved reply"]')?.textContent ?? null,
								};
							})()`),
								`saved output for model request ${request}`,
								5000,
							)
						expect(await savedOutput(1)).toEqual({
							name: tool.name,
							input: tool.input,
							reply: null,
						})
						expect(await savedOutput(2)).toEqual({
							name: null,
							input: null,
							reply: message.content.map(({ text }) => text).join(""),
						})
						const filteredHistory = "/sessions?status=waiting"
						await until(
							() =>
								evaluate<boolean>(`(() => {
									const link = document.querySelector('main a[href="${filteredHistory}#session-history-${session.id}"]');
									if (!link) return false;
									link.click();
									return true;
								})()`),
							"the link back to the filtered history",
						)
						await until(
							() =>
								evaluate<boolean>(
									`location.pathname + location.search === ${JSON.stringify(filteredHistory)} &&
									document.querySelector('main').innerText.includes('No sessions are waiting on you.')`,
								),
							"the empty waiting list after the turn completed",
						)
						await send("Page.navigate", {
							url: `${origin}/sessions/${session.id}?turn=1&request=${replyRequest.start.seq}#session-request-${replyRequest.start.seq}`,
						})
						const linkedRequest = await until(
							() =>
								evaluate<{
									label: string
									recorded: unknown
									selectedCount: number
								} | null>(`(() => {
									const items = [...document.querySelectorAll('[aria-label="Turn 1 activity"] [aria-current="location"]')]
									const item = items[0]
									const record = item?.querySelector('details[open] pre')
									if (!record || document.activeElement !== item) return null
									return {
										label: item.getAttribute('aria-label'),
										recorded: JSON.parse(record.textContent),
										selectedCount: items.length,
									}
								})()`),
							"the resumed request selected independently of the earlier request in the same turn",
						)
						expect(linkedRequest).toEqual({
							label: "Model request 2",
							recorded: replyRequest,
							selectedCount: 1,
						})
						const anchor = `session-tool-${tool.seq}`
						const toolLink = `${origin}/sessions/${session.id}?tool=${tool.seq}#${anchor}`
						await until(
							() =>
								evaluate<boolean>(`(() => {
								const card = document.getElementById(${JSON.stringify(anchor)})
								const summary = card?.querySelector('summary')
								if (!summary) return false
								if (!card.open) summary.click()
								return true
							})()`),
							"the committed tool card",
							5000,
						)
						await send("Page.bringToFront")
						await until(() => evaluate<boolean>("document.hasFocus()"), "the focused dashboard tab")
						await send("Browser.grantPermissions", {
							origin,
							permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
						})
						await click(`Copy link to ${tool.name} tool call`)
						await until(
							() =>
								evaluate<boolean>(
									`navigator.clipboard.readText().then(text => text === ${JSON.stringify(toolLink)})`,
								),
							"the exact tool URL in the clipboard",
						)
						const submittedBeforeLink = submissions.length
						pageLinkedHistory = true
						await send("Page.navigate", { url: toolLink })
						const linkedTool = await until(
							() =>
								evaluate<{
									input: unknown
									result: string | undefined
									hasAnswerForm: boolean
									selected: number
								} | null>(`(() => {
								const selected = [...document.querySelectorAll('summary[aria-current="location"]')]
								const card = document.getElementById(${JSON.stringify(anchor)})
								if (!card?.open || selected[0]?.parentElement !== card || document.activeElement !== selected[0]) return null
								const blocks = [...card.querySelectorAll('pre')].map(block => block.textContent)
								return {
									input: JSON.parse(blocks[0] ?? 'null'),
									result: blocks[1],
									hasAnswerForm: card.querySelector('form, textarea') !== null,
									selected: selected.length,
								}
							})()`),
							"the focused historical tool with its committed result",
						)
						expect(linkedTool).toEqual({
							input: tool.input,
							result,
							hasAnswerForm: false,
							selected: 1,
						})
						expect(linkedHistoryPages[0]).toBeNull()
						expect(linkedHistoryPages.some((page) => page !== null)).toBe(true)
						expect(submissions).toHaveLength(submittedBeforeLink)
					}),
				TEST_API_KEY,
			)
		} finally {
			await fixture.close()
		}
	},
)
