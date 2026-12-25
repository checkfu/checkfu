import { Checkfu } from "@checkfu/sdk"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { TEST_API_KEY, userMessage } from "./WorkerdStack.ts"

let stack: Awaited<ReturnType<typeof startPiSessionStack>> | undefined
let mcp: Awaited<ReturnType<typeof startFakeMcpServer>> | undefined

beforeAll(async () => {
	mcp = await startFakeMcpServer(null, { modern: true })
	stack = await startPiSessionStack({ waitForApply: true })
}, 660_000)

afterAll(async () => {
	try {
		await stack?.worker.stop()
	} finally {
		await Promise.all([stack?.fakeOpenAI.close(), stack?.fakeGitHub.close(), mcp?.close()])
	}
}, 120_000)

it.for([
	{ transport: "sse", result: "allow", ran: ["echo"], failed: false },
	{ transport: "websocket", result: "deny", ran: [], failed: true },
] as const)(
	"shows a reader on $transport the MCP call that waits, takes its $result, and shows the turn end",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ transport, result, ran, failed }, { signal }) => {
		if (stack === undefined || mcp === undefined) {
			throw new Error("The stack did not start.")
		}
		const { fakeOpenAI, worker, environmentId } = stack
		const { calls, url } = mcp
		const before = calls.length
		fakeOpenAI.setHandler(({ toolOutputs }) => {
			switch (toolOutputs.length) {
				case 0:
					return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
				case 1:
					return { kind: "tool_call", name: "mcp__docs__echo", arguments: { text: "approved" } }
				default:
					return { kind: "reply", text: "Done." }
			}
		})
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const agent = await client.agents.create({
				name: `Approved on ${transport}`,
				model: TEST_MODEL,
				mcp_servers: [{ type: "url", name: "docs", url }],
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						default_config: { permission_policy: { type: "always_ask" } },
					},
				],
			})
			const session = await client.sessions.create({
				agent: agent.id,
				environment_id: environmentId,
			})
			const stream = await client.sessions.events.stream(session.id, {}, { transport, signal })
			await client.sessions.events.send(session.id, { events: [userMessage("Echo once.")] })

			const seen: Array<readonly [number, string]> = []
			let waiting: string | undefined
			let outcome: boolean | undefined
			for await (const event of stream) {
				seen.push([event.seq, event.type])
				if (event.type === "agent.mcp_tool_use" && event.evaluated_permission === "ask") {
					waiting = event.tool_use_id
				}
				if (event.type === "agent.mcp_tool_result" && event.tool_use_id === waiting) {
					outcome = event.is_error
				}
				if (event.type !== "session.status_idle") {
					continue
				}
				if (event.stop_reason.type !== "requires_action") {
					expect(event.stop_reason.type).toBe("end_turn")
					break
				}
				if (waiting === undefined) {
					throw new Error(`The stream did not carry the waiting call: ${JSON.stringify(seen)}`)
				}
				expect(event.stop_reason.event_ids).toEqual([waiting])
				expect(calls).toHaveLength(before)
				await client.sessions.events.send(session.id, {
					events: [{ type: "user.tool_confirmation", tool_use_id: waiting, result }],
				})
			}

			expect(outcome).toBe(failed)
			expect(calls.slice(before).map(({ tool }) => tool)).toEqual(ran)
			const { listAllEvents } = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => agent.id,
				environmentId: () => environmentId,
			})
			expect(seen).toEqual((await listAllEvents(session.id)).map(({ seq, type }) => [seq, type]))
		} finally {
			await client.close()
		}
	},
)

it(
	"runs each turn with the tools and approval policy the session has when that turn starts",
	{ tags: ["acceptance"], timeout: 120_000 },
	async ({ signal }) => {
		if (stack === undefined || mcp === undefined) {
			throw new Error("The stack did not start.")
		}
		const { fakeOpenAI, worker, environmentId } = stack
		const { calls, url } = mcp
		const before = calls.length
		const ran = () => calls.slice(before).map(({ tool }) => tool)
		let step = 0
		fakeOpenAI.setHandler(() => {
			step += 1
			switch (step % 3) {
				case 1:
					return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
				case 2:
					return { kind: "tool_call", name: "mcp__docs__echo", arguments: { text: "once" } }
				default:
					return { kind: "reply", text: "Done." }
			}
		})
		const connected = (type: "always_allow" | "always_ask") => ({
			mcp_servers: [{ type: "url" as const, name: "docs", url }],
			tools: [
				{
					type: "mcp_toolset" as const,
					mcp_server_name: "docs",
					default_config: { permission_policy: { type } },
				},
			],
		})
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const agent = await client.agents.create({
				name: "Changing tools",
				model: TEST_MODEL,
				...connected("always_allow"),
			})
			const session = await client.sessions.create({
				agent: agent.id,
				environment_id: environmentId,
			})
			const { waitForSession, listAllEvents } = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => agent.id,
				environmentId: () => environmentId,
			})
			const runTurn = async (turn: number) => {
				await client.sessions.events.send(session.id, { events: [userMessage("Echo once.")] })
				await waitForSession(
					session.id,
					(read) => read.turn === turn && read.status !== "running",
					60_000,
					signal,
				)
				return (await listAllEvents(session.id)).findLast(
					({ type }) => type === "session.status_idle",
				)
			}

			expect(await runTurn(1)).toMatchObject({ stop_reason: { type: "end_turn" } })
			expect(ran()).toEqual(["echo"])

			const published = await client.agents.update(agent.id, { mcp_servers: [], tools: [] })
			await client.sessions.update(session.id, { agent_version: published.version })
			expect(await runTurn(2)).toMatchObject({ stop_reason: { type: "end_turn" } })
			expect(ran()).toEqual(["echo"])

			await client.sessions.update(session.id, connected("always_ask"))
			expect(await runTurn(3)).toMatchObject({ stop_reason: { type: "requires_action" } })
			expect(ran()).toEqual(["echo"])
		} finally {
			await client.close()
		}
	},
)
