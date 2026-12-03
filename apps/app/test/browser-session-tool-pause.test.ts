import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { startToolPauseFixture, toolPauseExample } from "../../api/test/workerd/ToolPauseFixture.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"resumes a live Session from a custom tool result after reloading the dashboard",
	{ tags: ["acceptance", "browser-session-tool-pause", "tool-result-ui"], timeout: 420_000 },
	async ({ signal }) => {
		assert.ok(chrome)
		const { task, preamble, result, reply, call } = toolPauseExample
		const fixture = await startToolPauseFixture(signal)
		try {
			const session = await fixture.createSession()
			const forward: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				return fetch(new Request(fixture.baseUrl + pathname + search, request))
			}
			const events = () => fixture.listAllEvents(session.id)
			const replies = async () => (await events()).filter(({ type }) => type === "agent.message")
			await withDashboard(
				forward,
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { send, evaluate } = browser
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
									if (button.disabled || button.textContent.trim() !== ${JSON.stringify(label)} || button.getClientRects().length === 0) return false;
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
						expect(pending).toMatchObject({ name: call.name, input: call.arguments })
						await reload()
						await see("Waiting on you")
						expect(await read()).not.toContain(preamble)
						expect(await read()).not.toContain("Turn 1 ended")
						await typeInto("Result", result)
						await click("Send result")
						await see(reply)
						expect(await replies()).toEqual([])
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
					}),
				TEST_API_KEY,
			)
		} finally {
			await fixture.close()
		}
	},
)
