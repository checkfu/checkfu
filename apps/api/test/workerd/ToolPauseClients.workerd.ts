import { once } from "node:events"
import { createInterface } from "node:readline"
import { accumulateSessionEvent } from "@checkfu/sdk"
import type { SessionMessagePreview } from "@checkfu/sdk"
import { SessionStreamEvent } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, expect, it } from "vitest"
import { installCodingClients } from "./CodingClients.ts"
import { startToolPauseFixture, toolPauseExample } from "./ToolPauseFixture.ts"

const readEvent = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.toCodecJson(SessionStreamEvent)),
)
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
			tags: ["acceptance", `tool-pause-live-reply-${surface}`, `tool-result-${surface}`],
			timeout: 300_000,
		},
		async ({ signal, task }) => {
			Object.assign(task.meta, { candidateIntegrity: installed.candidateIntegrity })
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
