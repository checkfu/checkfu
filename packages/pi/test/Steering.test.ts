import type { TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { runPiDurableTurn, steerPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

const deferred = () => {
	let resolve = () => {}
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

const turn = (operationId: string, text: string) => ({
	operationId,
	unpublishedOperationIds: [],
	turn: 1,
	provider: "openai",
	modelId: "gpt-4o-mini",
	system: null,
	text,
})

it("places a message sent mid-turn before the turn's next model call", async () => {
	const firstCall = deferred()
	const release = deferred()
	const prompts: Array<string> = []
	const models = makeScriptedPiModels(async (model, context) => {
		prompts.push(extractLastUserText(context))
		if (prompts.length === 1) {
			firstCall.resolve()
			await release.promise
			return {
				...makeAssistantReply(model, null, "", 10, 5),
				content: [{ type: "toolCall", id: "call_1", name: "lookup", arguments: {} }],
				stopReason: "toolUse",
			}
		}
		return makeAssistantReply(model, null, `Answered: ${extractLastUserText(context)}`, 10, 5)
	})
	const backend = await createInMemoryPiDurableBackend(models)
	try {
		const running = Effect.runPromise(runPiDurableTurn(backend, turn("turn:1", "Find the report")))
		await firstCall.promise
		expect(
			await Effect.runPromise(
				steerPiDurableTurn(backend, "turn:1", "turn:1:steer:a", "Only the March one"),
			),
		).toBe("steered")
		release.resolve()
		const outcome = await running
		expect(outcome).toMatchObject({ ok: true, reply: { text: "Answered: Only the March one" } })
		expect(prompts).toEqual(["Find the report", "Only the March one"])
	} finally {
		await backend.close()
	}
})

const texts = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		message.role === "toolResult"
			? []
			: [
					`${message.role}: ${
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
					}`,
				],
	)

// Pi answers a message that came after the run's last model call in a run of its own. The turn ends that run,
// whether it is still calling the model or has already answered.
it.each(["while Pi is answering it", "after Pi has answered it"] as const)(
	"keeps its own answer and leaves a message that came after its last model call to the next turn, %s",
	async (when) => {
		const firstCall = deferred()
		const release = deferred()
		let nextTurn = false
		const contexts: Array<ReadonlyArray<string>> = []
		const models = makeScriptedPiModels(async (model, context) => {
			contexts.push(texts(context))
			if (contexts.length === 1) {
				firstCall.resolve()
				await release.promise
				return makeAssistantReply(model, null, "Here is the report.", 10, 5)
			}
			if (!nextTurn) {
				if (when === "while Pi is answering it") {
					await new Promise(() => {})
				}
				return makeAssistantReply(model, null, "An answer nobody is shown.", 20, 7)
			}
			return makeAssistantReply(model, null, "Here is the March report.", 30, 9)
		})
		const backend = await createInMemoryPiDurableBackend(models)
		try {
			const running = Effect.runPromise(
				runPiDurableTurn(backend, turn("turn:1", "Find the report")),
			)
			await firstCall.promise
			expect(
				await Effect.runPromise(
					steerPiDurableTurn(backend, "turn:1", "turn:1:steer:a", "Only the March one"),
				),
			).toBe("steered")
			// Holding the lock the turn ends its steers under lets Pi finish answering the message first.
			const answered =
				when === "after Pi has answered it"
					? Effect.runPromise(
							backend.withLock(Effect.promise(() => backend.wait("turn:1:steer:a"))),
						)
					: undefined
			release.resolve()
			expect(await answered).toEqual(
				when === "after Pi has answered it" ? { status: "done" } : undefined,
			)
			expect(await running).toMatchObject({
				ok: true,
				reply: { text: "Here is the report.", late_steers: ["turn:1:steer:a"] },
			})
			expect(
				await Effect.runPromise(steerPiDurableTurn(backend, "turn:1", "turn:1:steer:b", "Thanks")),
			).toBe("idle")

			nextTurn = true
			const next = await Effect.runPromise(
				runPiDurableTurn(backend, { ...turn("turn:2", "Only the March one"), turn: 2 }),
			)
			expect(next).toMatchObject({ ok: true, reply: { text: "Here is the March report." } })
			expect(next).not.toHaveProperty("reply.late_steers")
			expect(contexts.at(-1)).toEqual([
				"user: Find the report",
				"assistant: Here is the report.",
				"user: Only the March one",
			])
		} finally {
			await backend.close()
		}
	},
)
