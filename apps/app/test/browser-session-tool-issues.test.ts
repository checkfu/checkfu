import assert from "node:assert/strict"
import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk/client"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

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
