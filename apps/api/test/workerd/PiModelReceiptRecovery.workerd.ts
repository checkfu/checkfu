import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import { expect, it } from "vitest"
import {
	PI_WORKER_STARTUP_TIMEOUT_MS,
	piSessionHelpers,
	startPiSessionStack,
} from "./PiSessionStack.ts"
import { testModelCost } from "./TestModel.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

it(
	"settles original Pi provider requests across repeated hard crashes without sending them again",
	{ tags: ["acceptance"], timeout: 600_000 },
	async ({ signal }) => {
		const stack = await startPiSessionStack({ signal })
		const { fakeOpenAI, fakeGitHub, agentId, environmentId } = stack
		let worker = stack.worker
		const { apiJson, createSession, listAllEvents, replyAfterTurn, waitForSession } =
			piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => agentId,
				environmentId: () => environmentId,
			})
		const firstPrompt = "Start a draft of today's market summary."
		const secondCrashPrompt = "Draft the risk appendix before the second crash."
		const laterPrompt = "Write a one-line closing summary."
		const laterReply = "Trading closed quietly today."
		let firstRestarted = false
		let secondRestarted = false
		try {
			fakeOpenAI.setHandler(({ lastUserText }) => {
				if (lastUserText === firstPrompt) {
					return firstRestarted
						? { kind: "reply", text: "The first interrupted request was sent again." }
						: { kind: "hold" }
				}
				if (lastUserText === secondCrashPrompt) {
					return secondRestarted
						? { kind: "reply", text: "The second interrupted request was sent again." }
						: { kind: "hold" }
				}
				return { kind: "reply", text: laterReply, inputTokens: 21, outputTokens: 7 }
			})
			const { id } = await createSession()
			const receipts = async () => {
				const read = await apiJson<{
					readonly data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
				}>(`/v1/sessions/${id}/usage/requests`)
				expect(read.status).toBe(200)
				return [...read.body.data].sort((left, right) => left.sequence - right.sequence)
			}
			const prompts = () => fakeOpenAI.requests.map(({ lastUserText }) => lastUserText)

			// First hard crash mid-request on turn 1.
			const submitted = await apiJson(`/v1/sessions/${id}/events`, {
				method: "POST",
				body: { events: [userMessage(firstPrompt)] },
			})
			expect(submitted.status).toBe(200)
			const firstHeld = await fakeOpenAI.waitForRequest(
				({ lastUserText }) => lastUserText === firstPrompt,
			)
			await expect
				.poll(async () => (await receipts()).map(({ turn, status }) => [turn, status]), {
					timeout: 20_000,
				})
				.toEqual([[1, "pending"]])
			const firstOriginal = (await receipts())[0]
			expect(firstOriginal).toMatchObject({ turn: 1, status: "pending", usage: null })

			await worker.crash()
			await expect.poll(firstHeld.aborted, { timeout: 15_000 }).toBe(true)
			firstRestarted = true
			worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, worker.stage, {
				signal,
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			})
			await waitForSession(
				id,
				(session) => session.status === "idle" && session.turn === 1,
				120_000,
			)
			expect(prompts()).toEqual([firstPrompt])
			await expect
				.poll(
					async () => {
						const events = await listAllEvents(id)
						return events.findLast((event) => event.type === "session.status_idle")
					},
					{ timeout: 20_000 },
				)
				.toMatchObject({ turn: 1, stop_reason: { type: "interrupted" } })
			const firstRecovered = {
				id: firstOriginal?.id,
				turn: 1,
				status: "settled",
				usage: null,
				cost: { type: "unknown", micro_usd: null },
			}
			await expect.poll(receipts, { timeout: 60_000 }).toMatchObject([firstRecovered])

			// Second hard crash mid-request on turn 2 on the same reopened Session and stage.
			const submittedSecond = await apiJson(`/v1/sessions/${id}/events`, {
				method: "POST",
				body: { events: [userMessage(secondCrashPrompt)] },
			})
			expect(submittedSecond.status).toBe(200)
			const secondHeld = await fakeOpenAI.waitForRequest(
				({ lastUserText }) => lastUserText === secondCrashPrompt,
			)
			await expect
				.poll(async () => (await receipts()).map(({ turn, status }) => [turn, status]), {
					timeout: 20_000,
				})
				.toEqual([
					[1, "settled"],
					[2, "pending"],
				])
			const secondOriginal = (await receipts())[1]
			expect(secondOriginal).toMatchObject({ turn: 2, status: "pending", usage: null })
			expect(secondOriginal?.id).toBeDefined()
			expect(secondOriginal?.id).not.toBe(firstOriginal?.id)

			await worker.crash()
			await expect.poll(secondHeld.aborted, { timeout: 15_000 }).toBe(true)
			secondRestarted = true
			worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, worker.stage, {
				signal,
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			})
			await waitForSession(
				id,
				(session) => session.status === "idle" && session.turn === 2,
				120_000,
			)
			expect(prompts()).toEqual([firstPrompt, secondCrashPrompt])
			await expect
				.poll(
					async () => {
						const events = await listAllEvents(id)
						return events.findLast((event) => event.type === "session.status_idle")
					},
					{ timeout: 20_000 },
				)
				.toMatchObject({ turn: 2, stop_reason: { type: "interrupted" } })
			const secondRecovered = {
				id: secondOriginal?.id,
				turn: 2,
				status: "settled",
				usage: null,
				cost: { type: "unknown", micro_usd: null },
			}
			await expect
				.poll(receipts, { timeout: 60_000 })
				.toMatchObject([firstRecovered, secondRecovered])

			// Follow-up turn after two consecutive hard crashes completes cleanly with priced usage.
			expect(await replyAfterTurn(id, laterPrompt, 3)).toBe(laterReply)
			expect(prompts()).toEqual([firstPrompt, secondCrashPrompt, laterPrompt])
			const messages = (await listAllEvents(id))
				.filter(({ type }) => type === "user.message" || type === "agent.message")
				.map(({ type, content }) => [type, content?.[0]?.text])
			expect(messages).toEqual([
				["user.message", firstPrompt],
				["user.message", secondCrashPrompt],
				["user.message", laterPrompt],
				["agent.message", laterReply],
			])
			await expect.poll(receipts, { timeout: 20_000 }).toMatchObject([
				firstRecovered,
				secondRecovered,
				{
					turn: 3,
					status: "settled",
					usage: { input_tokens: 21, output_tokens: 7 },
					cost: { type: "catalog_estimate", micro_usd: testModelCost(21, 7) },
				},
			])
		} finally {
			try {
				await worker.stop()
			} finally {
				await Promise.all([fakeOpenAI.close(), fakeGitHub.close()])
			}
		}
	},
)
