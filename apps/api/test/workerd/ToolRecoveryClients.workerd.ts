import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { expect, it } from "vitest"
import { installCodingClients } from "./CodingClients.ts"
import { startToolPauseFixture, toolPauseExample } from "./ToolPauseFixture.ts"

it(
	"resumes application tool calls after an installed SDK process restarts",
	{ tags: ["acceptance", "sdk-application-tool-recovery"], timeout: 360_000 },
	async ({ signal, task }) => {
		const installed = await installCodingClients()
		Object.assign(task.meta, { candidateIntegrity: installed.candidateIntegrity })
		try {
			const fixture = await startToolPauseFixture(signal)
			try {
				const { sdk, resumeApplicationTools: resume } = await installed.connect(
					fixture.baseUrl,
					fixture.agentId,
					fixture.environmentId,
					signal,
				)
				const directory = join(installed.root, "application-store")
				const scenario = toolPauseExample
				const callbacks = async () =>
					(await readFile(join(directory, "callbacks.jsonl"), "utf8"))
						.trim()
						.split("\n")
						.map(
							(line) =>
								JSON.parse(line) as {
									readonly invocationId: string
									readonly sessionId: string
									readonly title: string
								},
						)
				const answers = async (id: string) =>
					(await fixture.listAllEvents(id)).filter(({ type }) => type === "user.custom_tool_result")
				const startPaused = async () => {
					const { id } = await sdk.create([])
					await sdk.send(id, scenario.task)
					const pending = async () =>
						(await fixture.listAllEvents(id)).find(
							(event) =>
								event.type === "session.status_idle" &&
								event.stop_reason?.type === "requires_action",
						)
					await expect.poll(pending, { timeout: 30_000 }).toBeDefined()
					const event = await pending()
					assert.ok(event)
					return { sessionId: id, seq: event.seq }
				}
				fixture.requestTool()
				const first = await startPaused()
				const dropped = await resume(first.sessionId, directory, "before-delivery", first)
				const [pending] = dropped.result.calls
				assert.ok(pending)
				expect(pending).toMatchObject({ status: "submission_pending", name: scenario.call.name })
				expect(dropped.submitted).toEqual(["result-" + pending.invocationId])
				expect(await answers(first.sessionId)).toEqual([])
				expect(await callbacks()).toEqual([
					{
						invocationId: pending.invocationId,
						sessionId: first.sessionId,
						title: scenario.call.arguments.title,
					},
				])
				expect(
					JSON.parse(
						await readFile(join(directory, "outcomes", pending.invocationId + ".json"), "utf8"),
					),
				).toEqual({
					status: "succeeded",
					text: scenario.result,
				})

				const restarted = await resume(first.sessionId, directory, "normal")
				expect(restarted.pid).not.toBe(dropped.pid)
				expect(restarted.submitted).toEqual(dropped.submitted)
				expect(restarted.result.calls).toMatchObject([
					{
						invocationId: pending.invocationId,
						callId: pending.callId,
						status: "submitted",
					},
				])
				expect(await callbacks()).toHaveLength(1)
				fixture.finishReply()
				const proveAnswer = async (id: string, eventId: string | undefined, callId: string) => {
					expect(eventId).toEqual(expect.any(String))
					await expect
						.poll(
							async () =>
								(await fixture.listAllEvents(id)).find(({ type }) => type === "agent.message"),
							{ timeout: 25_000 },
						)
						.toMatchObject({ content: [{ text: scenario.reply }] })
					const committed = await answers(id)
					expect(committed).toEqual([
						expect.objectContaining({
							id: eventId,
							content: [{ type: "text", text: scenario.result }],
						}),
					])
					expect((await fixture.listAllEvents(id)).find(({ id }) => id === callId)).toMatchObject({
						type: "agent.custom_tool_use",
						name: scenario.call.name,
					})
				}
				await proveAnswer(first.sessionId, restarted.result.calls[0]?.resultEventId, pending.callId)
				expect((await resume(first.sessionId, directory, "normal", first)).result).toEqual({
					pause: null,
					calls: [],
				})

				const second = await startPaused()
				const afterCommit = await resume(second.sessionId, directory, "after-commit", second)
				const [confirmed] = afterCommit.result.calls
				assert.ok(confirmed)
				expect(confirmed.status).toBe("submitted")
				expect(afterCommit.submitted).toEqual(["result-" + confirmed.invocationId])
				await proveAnswer(second.sessionId, confirmed.resultEventId, confirmed.callId)

				const uncertain = await startPaused()
				expect((await resume(uncertain.sessionId, directory, "normal", second)).result).toEqual({
					pause: null,
					calls: [],
				})
				expect(await callbacks()).toHaveLength(2)
				const unknown = await resume(uncertain.sessionId, directory, "unknown", uncertain)
				const [unresolved] = unknown.result.calls
				assert.ok(unresolved)
				expect(unresolved.status).toBe("needs_recovery")
				expect(unknown.submitted).toEqual([])
				const replay = await resume(uncertain.sessionId, directory, "normal")
				expect(replay.result).toEqual(unknown.result)
				expect(replay.submitted).toEqual([])
				expect(await answers(uncertain.sessionId)).toEqual([])
				expect(await callbacks()).toHaveLength(3)
				expect((await readdir(join(directory, "effects"))).toSorted()).toEqual(
					[pending.invocationId, confirmed.invocationId, unresolved.invocationId].toSorted(),
				)

				await sdk.archive(uncertain.sessionId)
				await fixture.waitForSession(
					uncertain.sessionId,
					({ status, archived_at }) => status === "terminated" && archived_at !== null,
				)
				const afterArchive = await resume(uncertain.sessionId, directory, "normal", uncertain)
				expect(afterArchive.result).toEqual({ pause: null, calls: [] })
				expect(afterArchive.submitted).toEqual([])
				expect(await callbacks()).toHaveLength(3)
				expect(await answers(uncertain.sessionId)).toEqual([])
			} finally {
				await fixture.close()
			}
		} finally {
			await installed.close()
		}
	},
)
