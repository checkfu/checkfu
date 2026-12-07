import assert from "node:assert/strict"
import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk/client"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"
import { makeTranscriptFixture, rowLabel, transcriptSession } from "./transcript-fixture.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const key = "ck_tool_issues_browser_fixture"
const at = "2026-11-30T12:00:00.000Z"
const session: JsonSession = {
	type: "session",
	id: "sess_000000000000000000000001",
	title: "Reading list review",
	status: "idle",
	turn: 1,
	agent: {
		type: "agent",
		id: "agent_reading",
		version: 1,
		name: "Reading list helper",
		harness: "pi",
		model: { id: "fixture" },
		system: null,
		description: null,
		tools: [],
		mcp_servers: [],
	},
	environment_id: "env_reading",
	resources: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	vault_ids: [],
	metadata: {},
	usage: { input_tokens: 10, output_tokens: 4 },
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const atSequence = (seq: number) => ({
	id: `evt_${seq}`,
	seq,
	created_at: at,
	processed_at: new Date(Date.parse(at) + 500 * seq).toISOString(),
})
const recordedCalls: Array<JsonSessionEvent> = [
	{
		...atSequence(1),
		type: "user.message",
		content: [{ type: "text", text: "Review the reading list." }],
	},
]
for (const [index, title] of [
	"Field Notes",
	"River Maps",
	...Array.from({ length: 10 }, (_, n) => `Reading ${n + 1}`),
].entries()) {
	const tool_use_id = `tu_read_${index}`
	recordedCalls.push(
		{
			...atSequence(2 + 2 * index),
			type: "agent.mcp_tool_use",
			tool_use_id,
			mcp_server_name: "library",
			name: "read_title",
			input: { title },
			evaluated_permission: index === 11 ? "ask" : "allow",
		},
		index === 11
			? {
					...atSequence(3 + 2 * index),
					type: "user.tool_confirmation",
					tool_use_id,
					result: "deny",
					deny_message: "Leave the last title unread.",
				}
			: {
					...atSequence(3 + 2 * index),
					type: "agent.mcp_tool_result",
					tool_use_id,
					is_error: index > 0,
					content: [
						{
							type: "text",
							text: index === 0 ? "Field Notes is in progress." : `${title} could not be found.`,
						},
					],
				},
	)
}

it.skipIf(!required && !chrome)(
	"finds and reopens the pending tool in earlier Session history without discarding a draft",
	{ timeout: 75_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const fixture = makeTranscriptFixture(100)
		const path = `/sessions/${transcriptSession.id}`
		const apiPath = "/v1" + path
		const earlier: Array<number> = []
		let writes = 0
		await withDashboard(
			async (input, init) => {
				const request = new Request(input, init)
				const url = new URL(request.url)
				if (request.method !== "GET") {
					writes++
					return new Response(null, { status: 405 })
				}
				switch (url.pathname) {
					case apiPath:
						return Response.json(transcriptSession)
					case apiPath + "/events": {
						const cursor = url.searchParams.get("page")
						const end = cursor === null ? undefined : Number(cursor)
						if (end !== undefined) {
							earlier.push(end)
						}
						return Response.json(fixture.page(end))
					}
					case apiPath + "/events/stream":
						return new Response(
							new ReadableStream({
								start: (controller) =>
									controller.enqueue(new TextEncoder().encode(": connected\n\n")),
							}),
							{ headers: { "content-type": "text/event-stream" } },
						)
					default:
						return Response.json({ data: [], next_page: null })
				}
			},
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { send, evaluate } = browser
					const control = (label: string, parent = "document") =>
						`[...${parent}.querySelectorAll("button")].find(button => button.textContent.trim() === ${JSON.stringify(label)})`
					const click = (label: string) =>
						until(
							() =>
								evaluate<boolean>(`(() => {
				const button = ${control(label)}
				if (!button || button.disabled) return false
				button.click()
				return true
			})()`),
							label,
						)
					await send("Emulation.setDeviceMetricsOverride", {
						width: 390,
						height: 760,
						deviceScaleFactor: 1,
						mobile: false,
					})
					await send("Page.navigate", { url: origin + path })
					await enterDashboardKey(browser, key)
					await click("Sign in")
					const card = `document.getElementById("session-tool-${fixture.waitingSeq}")`
					const composer = `document.querySelector('textarea[aria-label="Message"]')`
					const conversation = `document.querySelector('[aria-label="Conversation"]')`
					const review = control("Review tool request", conversation)
					const activateReview = async () => {
						await until(
							() =>
								evaluate<boolean>(`(() => {
					const button = ${review}
					if (!button || button.disabled) return false
					button.focus()
					return document.activeElement === button
				})()`),
							"the review button at the start of the conversation",
						)
						const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }
						await send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" })
						await send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" })
						await until(
							() =>
								evaluate<boolean>(`(() => {
					const card = ${card}
					const summary = card?.querySelector("summary")
					const bounds = summary?.getBoundingClientRect()
					return card?.open && document.activeElement === summary &&
						bounds?.top >= 0 && bounds.bottom <= innerHeight && !!card.querySelector("textarea")
				})()`),
							"the exact pending card, open and focused in the viewport",
						)
					}
					await until(
						() => evaluate<boolean>(`Boolean(${card}?.open)`),
						"the pending call from the earlier page",
					)
					expect(earlier).toEqual([fixture.waitingSeq])
					const documentStart = await evaluate<number>("performance.timeOrigin")
					await evaluate(`(${composer}).focus()`)
					const draft = "Group the next titles by topic."
					await send("Input.insertText", { text: draft })
					for (let attempt = 0; attempt < 2; attempt++) {
						await evaluate(`(${card}).querySelector("summary").click()`)
						expect(await evaluate<boolean>(`(${card}).open`)).toBe(false)
						await activateReview()
					}
					expect(await evaluate<string>(`(${composer}).value`)).toBe(draft)
					expect(await evaluate<number>("performance.timeOrigin")).toBe(documentStart)
					expect(await evaluate<string>("location.pathname + location.search")).toBe(path)
					expect(writes).toBe(0)
					await evaluate(`(${control("Jump to latest", conversation)}).click()`)
					expect(await evaluate<string>("document.activeElement.innerText")).toContain(
						rowLabel(fixture.newest - 1),
					)
				}),
			key,
		)
	},
)

it.skipIf(!required && !chrome)(
	"finds failed and denied tool calls across the saved Session history in Chrome",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const sessionPath = `/v1/sessions/${session.id}`
		const eventPath = `${sessionPath}/events`
		let olderRead = false
		const diagnosticPages: Array<string | null> = []
		let exportLarge = false
		let exportReads = 0
		const exportPayload = "x".repeat(16 * 1024)
		const api: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const url = new URL(request.url)
			expect(request.headers.get("authorization")).toBe(`Bearer ${key}`)
			switch (url.pathname) {
				case sessionPath:
					return Response.json(session)
				case eventPath: {
					const page = url.searchParams.get("page")
					const browsing = url.searchParams.get("limit") === "20"
					if (browsing) {
						diagnosticPages.push(page)
					} else if (exportLarge) {
						const index = exportReads++
						const data = Array.from({ length: 100 }, (_, event) => ({
							...atSequence(2000 - index * 100 - event),
							type: "user.message",
							content: [{ type: "text", text: exportPayload }],
						}))
						return Response.json({ data, next_page: String(index + 1) })
					}
					if (page === "earlier") {
						olderRead = true
						return Response.json({ data: recordedCalls.slice(0, 5).toReversed(), next_page: null })
					}
					return Response.json({ data: recordedCalls.slice(5).toReversed(), next_page: "earlier" })
				}
				default:
					return Response.json({ data: [], next_page: null })
			}
		}
		await withDashboard(
			api,
			(origin) =>
				withChrome(chrome, async (browser) => {
					const { send, evaluate } = browser
					const panel = '[aria-label="Tool calls to review"]'
					const click = (selector: string, label: string) =>
						until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(selector)})].some(element => {
					if (element.disabled || element.getClientRects().length === 0 || element.textContent.trim() !== ${JSON.stringify(label)}) return false;
					element.click();
					return true;
				})`),
							label,
						)
					const seen = (text: string) =>
						until(
							() =>
								evaluate<boolean>(
									`document.querySelector(${JSON.stringify(panel)})?.innerText.includes(${JSON.stringify(text)})`,
								),
							text,
						)
					const openCall = (status: string) =>
						until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(`${panel} li summary`)})].some(element => {
				if (!element.textContent.includes(${JSON.stringify(status)}) || element.getClientRects().length === 0) return false;
				element.click();
				return true;
			})`),
							`the ${status} call`,
						)
					await send("Page.navigate", { url: `${origin}/sessions/${session.id}` })
					await enterDashboardKey(browser, key)
					await click("button", "Sign in")
					await click("button", "Session details")
					await click("main summary", "10 tool calls to review on this page")
					expect(diagnosticPages).toEqual([null])
					exportLarge = true
					await click("button", "Export trace")
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector("main").innerText.includes("16 MiB browser export limit")`,
							),
						"the oversized export warning",
					)
					exportLarge = false
					expect(exportReads).toBeGreaterThan(1)
					expect(diagnosticPages).toEqual([null])
					await openCall("Denied")
					await seen("Leave the last title unread.")
					await click("main summary", "Recorded events")
					await click('[aria-label="Recorded events"] button', "Older events")
					await click("main summary", "1 tool call to review on this page")
					await openCall("Failed")
					await seen('"title": "River Maps"')
					await seen("River Maps could not be found.")
					await seen("Recorded elapsed: 0.5 s")
					expect(
						await evaluate<string>(`document.querySelector(${JSON.stringify(panel)}).innerText`),
					).not.toContain("Field Notes")
					expect(olderRead).toBe(true)
					expect(diagnosticPages).toEqual([null, "earlier"])
				}),
			key,
		)
	},
)
