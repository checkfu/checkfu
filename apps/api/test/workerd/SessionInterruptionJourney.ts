import { expect } from "vitest"
import type { FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"

export const interruptedPreview = "The first draft begins here"
export const completedReply = "The revised outline is ready."

export async function sessionInterruptionJourney({
	baseUrl,
	model,
	sessionId,
	send,
	interrupt,
	observePreview,
	observeCleared,
}: {
	readonly baseUrl: string
	readonly model: FakeOpenAIResponsesServer
	readonly sessionId: string
	readonly send: (text: string) => Promise<void>
	readonly interrupt: () => Promise<void>
	readonly observePreview?: () => Promise<void>
	readonly observeCleared?: () => Promise<void>
}) {
	const { listAllEvents, waitForSession } = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})
	const index = model.requests.length
	const seed = "Remember that the report is about water quality."
	const remembered = "I will keep the report focused on water quality."
	const draft = "Start writing a detailed first draft."
	const followUp = "Use the topic we agreed on and write a one-line outline instead."
	const finish = Promise.withResolvers<void>()
	model.setHandler(({ lastUserText }) => {
		if (lastUserText === draft) {
			return {
				kind: "reply",
				text: interruptedPreview + ". This text should never be saved.",
				holdAfter: { splitAt: interruptedPreview.length, release: finish.promise },
			}
		}
		return { kind: "reply", text: lastUserText === seed ? remembered : completedReply }
	})
	const assistantMessages = async () =>
		(await listAllEvents(sessionId))
			.filter(({ type }) => type === "agent.message")
			.map(({ content }) => content?.[0]?.text)
	try {
		await send(seed)
		await waitForSession(sessionId, (session) => session.status === "idle" && session.turn === 1)
		expect(await assistantMessages()).toEqual([remembered])

		await send(draft)
		await expect
			.poll(() => model.requests.slice(index).map(({ lastUserText }) => lastUserText), {
				timeout: 20_000,
			})
			.toEqual([seed, draft])
		await observePreview?.()
		expect(await assistantMessages()).toEqual([remembered])
		await interrupt()
		await expect.poll(() => model.requests[index + 1]?.aborted(), { timeout: 20_000 }).toBe(true)
		await waitForSession(sessionId, (session) => session.status === "idle" && session.turn === 2)
		await observeCleared?.()
		const stopped = await listAllEvents(sessionId)
		const interruptions = stopped.filter(({ type }) => type === "user.interrupt")
		expect(interruptions).toHaveLength(1)
		expect(typeof interruptions[0]?.processed_at).toBe("string")
		expect(stopped.filter(({ type }) => type === "session.error")).toEqual([])
		expect(await assistantMessages()).toEqual([remembered])

		await send(followUp)
		await waitForSession(sessionId, (session) => session.status === "idle" && session.turn === 3)
		expect(await assistantMessages()).toEqual([remembered, completedReply])
		const requests = model.requests.slice(index)
		expect(requests.map(({ lastUserText }) => lastUserText)).toEqual([seed, draft, followUp])
		expect(requests.at(-1)?.assistantTexts).toContain(remembered)
		expect(requests.at(-1)?.assistantTexts.join(" ")).not.toContain(interruptedPreview)
	} finally {
		finish.resolve()
	}
}
