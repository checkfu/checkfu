import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import { expect, it } from "vitest"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

it(
	"settles the original Pi provider request after a crash without sending it again",
	{ tags: ["acceptance"], timeout: 480_000 },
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
		const laterPrompt = "Write a one-line closing summary."
		const laterReply = "Trading closed quietly today."
		let restarted = false
		try {
			fakeOpenAI.setHandler(({ lastUserText }) => {
				if (lastUserText === firstPrompt) {
					return restarted
						? { kind: "reply", text: "The interrupted request was sent again." }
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
			const submitted = await apiJson(`/v1/sessions/${id}/events`, {
				method: "POST",
				body: { events: [userMessage(firstPrompt)] },
			})
			expect(submitted.status).toBe(200)
			const held = await fakeOpenAI.waitForRequest(
				({ lastUserText }) => lastUserText === firstPrompt,
			)
			await expect
				.poll(async () => (await receipts()).map(({ turn, status }) => [turn, status]), {
					timeout: 20_000,
				})
				.toEqual([[1, "pending"]])
			const original = (await receipts())[0]
			expect(original).toMatchObject({ turn: 1, status: "pending", usage: null })

			await worker.crash()
			await expect.poll(held.aborted, { timeout: 15_000 }).toBe(true)
			restarted = true
			worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, worker.stage, {
				signal,
			})
			const prompts = () => fakeOpenAI.requests.map(({ lastUserText }) => lastUserText)
			await waitForSession(id, (session) => session.status === "idle" && session.turn === 1)
			expect(prompts()).toEqual([firstPrompt])
			await expect
				.poll(async () => {
					const events = await listAllEvents(id)
					return events.findLast((event) => event.type === "session.status_idle")
				})
				.toMatchObject({ stop_reason: { type: "interrupted" } })
			const recovered = {
				id: original?.id,
				turn: 1,
				status: "settled",
				usage: null,
				cost: { type: "unknown", micro_usd: null },
			}
			await expect.poll(receipts, { timeout: 60_000 }).toMatchObject([recovered])
			expect(await replyAfterTurn(id, laterPrompt, 2)).toBe(laterReply)
			expect(prompts()).toEqual([firstPrompt, laterPrompt])
			const messages = (await listAllEvents(id))
				.filter(({ type }) => type === "user.message" || type === "agent.message")
				.map(({ type, content }) => [type, content?.[0]?.text])
			expect(messages).toEqual([
				["user.message", firstPrompt],
				["user.message", laterPrompt],
				["agent.message", laterReply],
			])
			await expect.poll(receipts, { timeout: 20_000 }).toMatchObject([
				recovered,
				{
					turn: 2,
					status: "settled",
					usage: { input_tokens: 21, output_tokens: 7 },
					cost: { type: "catalog_estimate", micro_usd: 8 },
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
