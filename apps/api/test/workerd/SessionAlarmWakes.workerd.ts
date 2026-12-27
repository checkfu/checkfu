import { UNANSWERED_CONFIRMATION } from "@checkfu/pi/session-protocol"
import { expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import {
	PI_WORKER_STARTUP_TIMEOUT_MS,
	piSessionHelpers,
	startPiSessionStack,
} from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

// The shortest time an agent can give a person to answer.
const ANSWER_SECONDS = 60
const SCHEDULED_AHEAD_MS = 30_000
const WAKE_TIMEOUT_MS = 240_000

it(
	"starts a scheduled message and gives up an unanswered confirmation when each is due, with nobody asking, also after a killed Worker",
	{ tags: ["acceptance"], timeout: 900_000 },
	async ({ signal }) => {
		const stack = await startPiSessionStack({ signal })
		const { fakeOpenAI, fakeGitHub, environmentId } = stack
		let { worker } = stack
		try {
			const { apiJson, createResource, waitForSession, listAllEvents } = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => "",
				environmentId: () => environmentId,
			})
			const agent = await createResource("/v1/agents", {
				name: "Night desk",
				model: TEST_MODEL,
				requires_action_timeout_seconds: ANSWER_SECONDS,
				tools: [
					{
						type: "agent_toolset",
						default_config: { enabled: false },
						configs: [{ name: "write", enabled: true, permission_policy: { type: "always_ask" } }],
					},
				],
			})
			fakeOpenAI.setHandler(({ lastUserText, toolOutputs }) =>
				lastUserText.startsWith("Write") && toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "write",
							arguments: { path: "note.txt", content: "Nobody allowed this." },
						}
					: { kind: "reply", text: `Done: ${lastUserText}` },
			)
			const send = async (text: string, scheduled_for?: string) => {
				const { id } = await createResource("/v1/sessions", {
					agent: agent.id,
					environment_id: environmentId,
				})
				const submit = () =>
					apiJson(`/v1/sessions/${id}/events`, {
						method: "POST",
						body: {
							events: [
								{
									...userMessage(text),
									...(scheduled_for === undefined ? {} : { scheduled_for, id: "wake-up" }),
								},
							],
						},
					})
				const sent = await submit()
				expect(sent.status, JSON.stringify(sent.body)).toBe(200)
				return { id, submit, receipt: sent.body }
			}
			const stops = async (id: string) =>
				(await listAllEvents(id)).flatMap(({ type, stop_reason }) =>
					type === "session.status_idle" ? [stop_reason?.type] : [],
				)
			const requestsAfterWaking = (ask: string, later: string) =>
				fakeOpenAI.requests.filter(
					({ lastUserText, toolOutputs }) =>
						lastUserText === later || (lastUserText === ask && toolOutputs.length > 0),
				)

			/** One session that waits for an answer and one that waits for its message's time. */
			const putToSleep = async (when: string) => {
				const ask = `Write a note ${when}.`
				const later = `Good morning ${when}.`
				const askedAt = Date.now()
				const { id: waiting } = await send(ask)
				await expect
					.poll(() => stops(waiting), { timeout: 45_000, interval: 500 })
					.toEqual(["requires_action"])
				const dueAt = Date.now() + SCHEDULED_AHEAD_MS
				const { id: scheduled, submit, receipt } = await send(later, new Date(dueAt).toISOString())
				return { ask, later, askedAt, dueAt, waiting, scheduled, submit, receipt }
			}

			// A read of a running session restarts a turn that was lost. So nothing here calls the API until the
			// model has been asked: only the session's own alarm can have done that.
			const expectWoken = async ({
				ask,
				later,
				askedAt,
				dueAt,
				waiting,
				scheduled,
				submit,
				receipt,
			}: Awaited<ReturnType<typeof putToSleep>>) => {
				await Promise.all([
					fakeOpenAI
						.waitForRequest(({ lastUserText }) => lastUserText === later, WAKE_TIMEOUT_MS)
						.then(() => expect(Date.now()).toBeGreaterThanOrEqual(dueAt)),
					fakeOpenAI
						.waitForRequest(
							({ lastUserText, toolOutputs }) => lastUserText === ask && toolOutputs.length > 0,
							WAKE_TIMEOUT_MS,
						)
						.then(({ toolOutputs }) => {
							expect(Date.now()).toBeGreaterThanOrEqual(askedAt + ANSWER_SECONDS * 1000)
							expect(toolOutputs.join("\n")).toContain(UNANSWERED_CONFIRMATION)
						}),
				])
				for (const id of [waiting, scheduled]) {
					await waitForSession(id, ({ status, turn }) => status === "idle" && turn === 1, 60_000)
				}
				await expect
					.poll(() => stops(waiting), { timeout: 30_000, interval: 500 })
					.toEqual(["requires_action", "end_turn"])
				await expect
					.poll(() => stops(scheduled), { timeout: 30_000, interval: 500 })
					.toEqual(["end_turn"])
				const retry = await submit()
				expect(retry.status).toBe(200)
				expect(retry.body).toEqual(receipt)
				const said = (await listAllEvents(scheduled)).filter(({ type }) => type === "user.message")
				expect(said).toMatchObject([{ content: [{ type: "text", text: later }] }])
				expect(requestsAfterWaking(ask, later)).toHaveLength(2)
			}

			await expectWoken(await putToSleep("while the Worker runs"))

			const asleep = await putToSleep("across a killed Worker")
			await worker.crash()
			expect(requestsAfterWaking(asleep.ask, asleep.later)).toEqual([])
			worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, worker.stage, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				signal,
			})
			await expectWoken(asleep)
		} finally {
			const { stage } = worker
			try {
				await worker.stop()
			} finally {
				await Promise.all([
					fakeOpenAI.close(),
					fakeGitHub.close(),
					removeCrashedRuntimes(new Set([stage])),
				])
			}
		}
	},
)
