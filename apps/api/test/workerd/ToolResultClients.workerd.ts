import type {
	ListSessionEventsResponse,
	ListSessionsResponse,
	SendSessionEventsBody,
	SendSessionEventsResponse,
} from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startToolPauseFixture, toolPauseExample } from "./ToolPauseFixture.ts"

interface ToolResultDriver {
	readonly create: () => Promise<{ readonly id: string }>
	readonly send: (session: string, prompt: string) => Promise<void>
	readonly sessionEvents: (session: string) => Promise<typeof ListSessionEventsResponse.Encoded>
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
		tags: ["acceptance", "tool-result-mcp"],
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
		tags: ["acceptance", "tool-result-yaml"],
		timeout: 240_000,
	},
	async ({ signal, task }) => {
		const installed = await installCodingClients()
		try {
			Object.assign(task.meta, { candidateIntegrity: installed.candidateIntegrity })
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
