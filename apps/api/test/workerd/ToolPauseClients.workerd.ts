import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { accumulateSessionEvent, Checkfu } from "@checkfu/sdk"
import type { JsonSessionStreamEvent, SessionMessagePreview } from "@checkfu/sdk"
import { SessionStreamEvent } from "@checkfu/sdk/Api"
import type { CreateAgentBody } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, expect, it } from "vitest"
import { clientGroup } from "../../../../tools/release/Journeys.ts"
import { codingMcpClient, installCodingClients } from "./CodingClients.ts"
import { startToolPauseFixture, toolPauseExample } from "./ToolPauseFixture.ts"
import { TEST_API_KEY } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const checkEvent = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.toCodecJson(SessionStreamEvent)),
)
// The JSON a client prints: checked against the schema, kept as the Promise client reads it.
const readEvent = (line: string): JsonSessionStreamEvent => {
	checkEvent(line)
	return JSON.parse(line) as JsonSessionStreamEvent
}
let installed: Awaited<ReturnType<typeof installCodingClients>>
beforeAll(async () => {
	installed = await installCodingClients()
}, 120_000)
afterAll(async () => {
	await installed?.close()
})

for (const surface of ["sdk", "cli"] as const) {
	it(
		`resumes a live Session from a tool result through the installed ${surface}`,
		{
			tags: ["acceptance", clientGroup(surface)],
			timeout: 300_000,
		},
		async ({ signal, task }) => {
			const scenario = toolPauseExample
			const fixture = await startToolPauseFixture(signal)
			try {
				const clients = await installed.connect(
					fixture.baseUrl,
					fixture.agentId,
					fixture.environmentId,
					signal,
				)
				const driver = clients[surface]
				const { id } = await driver.create([])
				const waiting = async () => {
					const filter = { agent_id: fixture.agentId, requires_action: true, limit: 1 }
					return surface === "sdk"
						? clients.searchSessionsFromSdk(filter)
						: (await clients.searchSessionsFromCli(filter)).data
				}
				await driver.send(id, scenario.setup)
				await fixture.waitForSession(id, (state) => state.status === "idle" && state.turn === 1)
				const events = () => fixture.listAllEvents(id)
				const replies = async () => (await events()).filter(({ type }) => type === "agent.message")
				const saved = await replies()
				expect(saved).toMatchObject([{ content: [{ text: scenario.setupReply }] }])
				const child = clients.streamSession(surface, id)
				const closed = once(child, "close")
				void closed.catch(() => undefined)
				const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
				let sent = false
				let preview: SessionMessagePreview | undefined
				let preambleId: string | undefined
				let toolUseId: string | undefined
				let replyId: string | undefined
				let committed: string | undefined
				try {
					for await (const line of lines) {
						const event = readEvent(line)
						if (!sent) {
							if (event.type === "session.status_idle" && event.turn === 1) {
								sent = true
								await driver.send(id, scenario.task)
							}
							continue
						}
						preview = accumulateSessionEvent(preview, event)
						if (event.type === "event_delta" && preview?.content[0]?.text === scenario.preamble) {
							preambleId = preview.id
							expect(await replies()).toEqual(saved)
							fixture.requestTool()
						}
						if (event.type === "agent.custom_tool_use") {
							expect(event).toMatchObject({
								name: scenario.call.name,
								input: scenario.call.arguments,
							})
							toolUseId = event.tool_use_id
						}
						if (
							event.type === "session.status_idle" &&
							event.stop_reason.type === "requires_action"
						) {
							expect(preambleId).toBeDefined()
							expect(preview).toBeUndefined()
							if (toolUseId === undefined) {
								throw new Error("The paused Session did not identify the tool call.")
							}
							await expect
								.poll(waiting, { timeout: 20_000 })
								.toMatchObject([{ id, status: "idle", requires_action: true }])
							await clients.sendEvents(surface, id, {
								events: [
									{
										type: "user.custom_tool_result",
										custom_tool_use_id: toolUseId,
										content: [{ type: "text", text: scenario.result }],
									},
								],
							})
						}
						if (event.type === "event_delta" && preview?.content[0]?.text === scenario.reply) {
							replyId = preview.id
							expect(replyId).not.toBe(preambleId)
							expect(await replies()).toEqual(saved)
							fixture.finishReply()
						}
						if (event.type === "agent.message") {
							expect(replyId).toBeDefined()
							expect(event.id).toBe(replyId)
							expect(event.content).toEqual([{ type: "text", text: scenario.reply }])
							committed = event.id
						}
						if (
							event.type === "session.status_idle" &&
							event.stop_reason.type === "end_turn" &&
							sent
						) {
							break
						}
					}
					await expect.poll(waiting, { timeout: 20_000 }).toEqual([])
					expect(committed).toBeDefined()
					expect(await replies()).toMatchObject([
						...saved,
						{ id: committed, content: [{ text: scenario.reply }] },
					])
					expect(
						(await events()).filter(({ type }) => type === "user.custom_tool_result"),
					).toMatchObject([{ custom_tool_use_id: toolUseId, content: [{ text: scenario.result }] }])
					expect(
						fixture.calls.map(({ step, input, tool_results }) => ({ step, input, tool_results })),
					).toMatchObject([
						{ step: 1, input: scenario.setup, tool_results: [] },
						{ step: 1, input: scenario.task, tool_results: [] },
						{
							step: 2,
							input: scenario.task,
							tool_results: [{ ...scenario.call, text: scenario.result, is_error: false }],
						},
					])
				} finally {
					lines.close()
					child.kill()
					await closed
				}
			} finally {
				await fixture.close()
			}
		},
	)
}

it(
	"preserves exact workspace tool policies through project YAML, the installed clients and management MCP",
	{ tags: ["acceptance", clientGroup("yaml")], timeout: 300_000 },
	async ({ signal }) => {
		const fixture = await startToolPauseFixture(signal)
		try {
			const clients = await installed.connect(
				fixture.baseUrl,
				fixture.agentId,
				fixture.environmentId,
				signal,
			)
			await expect.poll(fixture.mcpAddress, { timeout: 30_000 }).toMatch(/^http:/u)
			const mcpAddress = fixture.mcpAddress()
			assert.ok(mcpAddress)
			const mcp = await codingMcpClient(
				`${mcpAddress}/mcp`,
				fixture.baseUrl,
				fixture.agentId,
				fixture.environmentId,
			)
			const reader = new Checkfu({ baseURL: fixture.baseUrl, apiKey: TEST_API_KEY })
			try {
				const policy = [
					{
						type: "agent_toolset",
						default_config: { enabled: false },
						configs: [
							{ name: "read", enabled: true },
							{ name: "write", enabled: true, permission_policy: { type: "always_ask" } },
						],
					},
				] as const
				const body = (name: string): CreateAgentBody => ({
					name,
					model: TEST_MODEL,
					tools: policy,
				})
				const path = await mkdtemp(join(installed.root, "workspace-policy-"))
				await mkdir(join(path, "agents"))
				await writeFile(
					join(path, "agents", "visitor-desk.yaml"),
					[
						"name: Visitor desk from project",
						`model: ${TEST_MODEL}`,
						"tools:",
						"  - type: agent_toolset",
						"    default_config:",
						"      enabled: false",
						"    configs:",
						"      - name: read",
						"        enabled: true",
						"      - name: write",
						"        enabled: true",
						"        permission_policy:",
						"          type: always_ask",
					].join("\n"),
				)
				expect(await clients.applyProject(path, "--dry-run")).toMatchObject([{ action: "create" }])
				const [applied] = await clients.applyProject(path, "--yes")
				assert.ok(applied?.id)
				expect(await clients.applyProject(path, "--dry-run")).toMatchObject([
					{ action: "unchanged", id: applied.id },
				])

				const admissions = [
					{ id: applied.id, name: "Visitor desk from project" },
					{
						...(await clients.createAgent("cli", body("Visitor desk from CLI"))),
						name: "Visitor desk from CLI",
					},
					{
						...(await clients.createAgent("sdk", body("Visitor desk from SDK"))),
						name: "Visitor desk from SDK",
					},
					{
						...(await mcp.createAgent(body("Visitor desk from MCP"))),
						name: "Visitor desk from MCP",
					},
				]
				expect(new Set(admissions.map(({ id }) => id)).size).toBe(admissions.length)
				for (const { id, name } of admissions) {
					expect(await reader.agents.retrieve(id, { version: 1 })).toMatchObject({
						id,
						name,
						version: 1,
						tools: policy,
					})
				}
			} finally {
				await Promise.all([reader.close(), mcp.close()])
			}
		} finally {
			await fixture.close()
		}
	},
)
