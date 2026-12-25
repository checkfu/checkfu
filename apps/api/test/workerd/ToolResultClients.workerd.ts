import { Checkfu, runWithLocalTools, defineTool } from "@checkfu/sdk"
import type { ListSessionEventsResponse } from "@checkfu/sdk"
import { TEST_API_KEY } from "./WorkerdStack.ts"
import type {
	ListSessionsResponse,
	SendSessionEventsBody,
	SendSessionEventsResponse,
} from "@checkfu/sdk/Api"
import { expect, it, vi } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startToolPauseFixture, toolPauseExample } from "./ToolPauseFixture.ts"

interface ToolResultDriver {
	readonly create: () => Promise<{ readonly id: string }>
	readonly send: (session: string, prompt: string) => Promise<void>
	readonly sessionEvents: (session: string) => Promise<ListSessionEventsResponse>
	readonly waitingSessions: () => Promise<typeof ListSessionsResponse.Encoded>
	readonly sendEvents: (
		session: string,
		body: typeof SendSessionEventsBody.Encoded,
	) => Promise<typeof SendSessionEventsResponse.Encoded>
}

const completed = <Event extends { readonly type: string }>(entries: ReadonlyArray<Event>) =>
	entries.filter(({ type }) => type === "agent.message" || type === "user.custom_tool_result")

const verifyResult = async (
	fixture: Awaited<ReturnType<typeof startToolPauseFixture>>,
	driver: ToolResultDriver,
) => {
	const example = toolPauseExample
	const { id } = await driver.create()
	const events = async () => (await driver.sessionEvents(id)).data
	fixture.requestTool()
	await driver.send(id, example.task)
	await expect
		.poll(async () => (await events()).find(({ type }) => type === "session.status_idle"), {
			timeout: 20_000,
		})
		.toMatchObject({ stop_reason: { type: "requires_action" } })
	await expect.poll(driver.waitingSessions, { timeout: 20_000 }).toMatchObject({
		data: [{ id, status: "idle", requires_action: true }],
		next_page: null,
	})
	const pending = (await events()).find(({ type }) => type === "agent.custom_tool_use")
	if (pending?.type !== "agent.custom_tool_use") {
		throw new Error("The client did not read the paused tool call.")
	}
	expect(pending).toMatchObject({ name: example.call.name, input: example.call.arguments })
	const body = {
		events: [
			{
				id: "reading-list-result",
				type: "user.custom_tool_result",
				custom_tool_use_id: pending.tool_use_id,
				content: [{ type: "text", text: example.result }],
			},
		],
	} as const satisfies typeof SendSessionEventsBody.Encoded
	const first = await driver.sendEvents(id, body)
	const retry = await driver.sendEvents(id, body)
	const receiptId = first.data[0]?.id
	expect(typeof receiptId).toBe("string")
	expect(first.data).toMatchObject([
		{
			type: "user.custom_tool_result",
			custom_tool_use_id: pending.tool_use_id,
		},
	])
	expect(retry.data.map(({ id }) => id)).toEqual(first.data.map(({ id }) => id))
	fixture.finishReply()
	const expected = [
		{
			id: receiptId,
			type: "user.custom_tool_result",
			custom_tool_use_id: pending.tool_use_id,
			content: body.events[0].content,
		},
		{ type: "agent.message", content: [{ text: example.reply }] },
	]
	await expect
		.poll(async () => completed(await events()), { timeout: 20_000 })
		.toMatchObject(expected)
	expect(completed(await fixture.listAllEvents(id))).toMatchObject(expected)
	await expect.poll(driver.waitingSessions, { timeout: 20_000 }).toMatchObject({ data: [] })
	expect(
		fixture.calls.map(({ input, step, tool_results }) => ({ input, step, tool_results })),
	).toMatchObject([
		{ input: example.task, step: 1, tool_results: [] },
		{
			input: example.task,
			step: 2,
			tool_results: [{ ...example.call, text: example.result, is_error: false }],
		},
	])
}

it(
	"reads a paused tool, answers once, and reads the reply through MCP",
	{
		tags: ["acceptance", "coding-sdk-mcp"],
		timeout: 180_000,
	},
	async ({ signal }) => {
		const fixture = await startToolPauseFixture(signal)
		try {
			await expect.poll(fixture.mcpAddress, { timeout: 20_000 }).toBeDefined()
			const address = fixture.mcpAddress()
			if (address === undefined) {
				throw new Error("MCP Worker did not announce its address.")
			}
			const client = await codingMcpClient(
				`${address}/mcp`,
				fixture.baseUrl,
				fixture.agentId,
				fixture.environmentId,
			)
			try {
				await verifyResult(fixture, {
					create: () => client.driver.create([]),
					send: client.driver.send,
					waitingSessions: () =>
						client.searchSessions({ agent_id: fixture.agentId, requires_action: true, limit: 1 }),
					...(await client.eventTools()),
				})
			} finally {
				await client.close()
			}
		} finally {
			await fixture.close()
		}
	},
)

it(
	"reads a paused tool and answers once with a YAML event in the installed CLI",
	{
		tags: ["acceptance", "coding-cli-yaml"],
		timeout: 240_000,
	},
	async ({ signal, task }) => {
		const installed = await installCodingClients()
		try {
			const fixture = await startToolPauseFixture(signal)
			try {
				const clients = await installed.connect(
					fixture.baseUrl,
					fixture.agentId,
					fixture.environmentId,
					signal,
				)
				await verifyResult(fixture, {
					create: () => clients.yaml.create([]),
					send: clients.yaml.send,
					sessionEvents: clients.sessionEvents,
					waitingSessions: () =>
						clients.searchSessionsFromCli({
							agent_id: fixture.agentId,
							requires_action: true,
							limit: 1,
						}),
					sendEvents: (id, body) => clients.sendEvents("yaml", id, body),
				})
			} finally {
				await fixture.close()
			}
		} finally {
			await installed.close()
		}
	},
)

it(
	"leaves a busy turn's tool to its owner while following the queued prompt over SSE",
	{ tags: ["acceptance", "coding-sdk-mcp"], timeout: 180_000 },
	async ({ signal }) => {
		const fixture = await startToolPauseFixture(signal)
		const client = new Checkfu({ baseURL: fixture.baseUrl, apiKey: TEST_API_KEY })
		try {
			const { id } = await fixture.createSession()
			const events = async () =>
				(await client.sessions.events.list(id, { order: "asc", limit: 100 })).data
			await client.sessions.events.send(id, {
				events: [
					{ type: "user.message", content: [{ type: "text", text: toolPauseExample.task }] },
				],
			})
			await expect.poll(() => fixture.calls.length, { timeout: 20_000 }).toBe(1)
			const execute = vi.fn(() => toolPauseExample.result)
			const answerEarlierCall = async () => {
				await expect
					.poll(
						async () => (await events()).filter((event) => event.type === "user.message").length,
						{ timeout: 20_000 },
					)
					.toBe(2)
				fixture.requestTool()
				await expect
					.poll(
						async () => (await events()).find((event) => event.type === "session.status_idle"),
						{ timeout: 20_000 },
					)
					.toMatchObject({ turn: 1, stop_reason: { type: "requires_action" } })
				const pending = (await events()).find((event) => event.type === "agent.custom_tool_use")
				if (pending?.type !== "agent.custom_tool_use") {
					throw new Error("Missing first turn's tool call")
				}
				await client.sessions.events.send(id, {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: pending.tool_use_id,
							content: [{ type: "text", text: toolPauseExample.result }],
						},
					],
				})
				fixture.finishReply()
			}
			const [result] = await Promise.all([
				runWithLocalTools(client, {
					sessionId: id,
					tools: [
						defineTool({
							name: toolPauseExample.call.name,
							description: "Read",
							inputSchema: { type: "object" },
							execute,
						}),
					],
					prompt: toolPauseExample.setup,
					transport: "sse",
					signal: AbortSignal.timeout(60_000),
				}),
				answerEarlierCall(),
			])
			expect(execute).not.toHaveBeenCalled()
			expect(result.text).toBe(toolPauseExample.setupReply)
			expect(result.events.at(-1)).toMatchObject({ type: "session.status_idle", turn: 2 })
		} finally {
			await client.close()
			await fixture.close()
		}
	},
)

it(
	"answers a paused local tool over the session socket",
	{ tags: ["acceptance", "coding-sdk-mcp"], timeout: 180_000 },
	async ({ signal }) => {
		const fixture = await startToolPauseFixture(signal)
		try {
			const { id } = await fixture.createSession()
			const methods: Array<string> = []
			const client = new Checkfu({
				baseURL: fixture.baseUrl,
				apiKey: TEST_API_KEY,
				fetch: (input, init) => {
					methods.push(init?.method ?? "GET")
					return fetch(input, init)
				},
			})
			fixture.requestTool()
			fixture.finishReply()
			const result = await runWithLocalTools(client, {
				sessionId: id,
				tools: [
					defineTool({
						name: toolPauseExample.call.name,
						description: "Read",
						inputSchema: { type: "object" },
						execute: () => toolPauseExample.result,
					}),
				],
				prompt: toolPauseExample.task,
				transport: "websocket",
				signal: AbortSignal.timeout(30_000),
			})
			expect(result.text).toBe(toolPauseExample.reply)
			expect(result.toolRuns).toHaveLength(1)
			expect(result.events.at(-1)).toMatchObject({ type: "session.status_idle", turn: 1 })
			expect(methods).toEqual(["GET", "POST"])
			const unauthorized = new Checkfu({ baseURL: fixture.baseUrl, apiKey: "ck_invalid" })
			try {
				await expect(
					Promise.resolve(
						unauthorized.sessions.events.stream(
							id,
							{},
							{ transport: "websocket", signal: AbortSignal.timeout(5000) },
						),
					),
				).rejects.toMatchObject({ status: 401 })
			} finally {
				await unauthorized.close()
			}
			const history = await client.sessions.events.list(id, { order: "asc", limit: 100 })
			const first = history.data[0]
			if (!first) {
				throw new Error("Missing session history")
			}
			const opened: Array<WebSocket> = []
			class ObservedSocket extends WebSocket {
				constructor(url: URL | string) {
					super(url)
					opened.push(this)
				}
			}
			vi.stubGlobal("WebSocket", ObservedSocket)
			try {
				const seen: Array<number> = []
				for await (const event of client.sessions.events.stream(
					id,
					{ after: 0 },
					{
						transport: "websocket",
						headers: { "last-event-id": String(first.seq) },
						signal: AbortSignal.timeout(15_000),
					},
				)) {
					if ("seq" in event && typeof event.seq === "number") {
						seen.push(event.seq)
					}
					if (seen.length === history.data.length - 1) {
						opened[0]?.close()
						await client.sessions.events.send(id, {
							events: [
								{ type: "user.message", content: [{ type: "text", text: toolPauseExample.setup }] },
							],
						})
					}
					if (opened.length > 1) {
						break
					}
				}
				expect(opened.length).toBe(2)
				expect(seen.at(-1)).toBe((history.data.at(-1)?.seq ?? 0) + 1)
				expect(seen.slice(0, history.data.length - 1)).toEqual(
					history.data.slice(1).map((event) => event.seq),
				)
			} finally {
				vi.unstubAllGlobals()
				await client.close()
			}
		} finally {
			await fixture.close()
		}
	},
)
