import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import { expect, it } from "vitest"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

it(
	"settles the original Pi provider request and records the retry during turn recovery",
	{ tags: ["acceptance", "pi-receipt-recovery"], timeout: 240_000 },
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
		const resumedReply = "The draft covers today's trading."
		const laterPrompt = "Write a one-line closing summary."
		const laterReply = "Trading closed quietly today."
		const finishRetry = Promise.withResolvers<string | null>()
		let restarted = false
		try {
			fakeOpenAI.setHandler(({ lastUserText }) => {
				if (lastUserText === firstPrompt) {
					return restarted ? { kind: "hold", release: finishRetry.promise } : { kind: "hold" }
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
			await expect.poll(prompts, { timeout: 75_000 }).toEqual([firstPrompt, firstPrompt])
			const recovered = {
				id: original?.id,
				turn: 1,
				status: "settled",
				usage: null,
				cost: { type: "unknown", micro_usd: null },
			}
			await expect
				.poll(receipts, { timeout: 20_000 })
				.toMatchObject([recovered, { sequence: 2, turn: 1, status: "pending", usage: null }])
			const retry = (await receipts())[1]
			expect(retry?.id).toBeDefined()
			expect(retry?.id).not.toBe(original?.id)
			finishRetry.resolve(resumedReply)
			await waitForSession(id, (session) => session.status === "idle" && session.turn === 1)
			expect(await replyAfterTurn(id, laterPrompt, 2)).toBe(laterReply)
			expect(prompts()).toEqual([firstPrompt, firstPrompt, laterPrompt])
			const messages = (await listAllEvents(id))
				.filter(({ type }) => type === "user.message" || type === "agent.message")
				.map(({ type, content }) => [type, content?.[0]?.text])
			expect(messages).toEqual([
				["user.message", firstPrompt],
				["agent.message", resumedReply],
				["user.message", laterPrompt],
				["agent.message", laterReply],
			])
			await expect.poll(receipts, { timeout: 20_000 }).toMatchObject([
				recovered,
				{
					id: retry?.id,
					turn: 1,
					status: "settled",
					usage: { input_tokens: 12, output_tokens: 6 },
					cost: { type: "catalog_estimate", micro_usd: 6 },
				},
				{
					turn: 2,
					status: "settled",
					usage: { input_tokens: 21, output_tokens: 7 },
					cost: { type: "catalog_estimate", micro_usd: 8 },
				},
			])
		} finally {
			finishRetry.resolve(null)
			try {
				await worker.stop()
			} finally {
				await Promise.all([fakeOpenAI.close(), fakeGitHub.close()])
			}
		}
	},
)
