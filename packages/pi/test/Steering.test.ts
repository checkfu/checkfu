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

it("ends the turn only after answering a message that arrived as the run was finishing", async () => {
	const firstCall = deferred()
	const release = deferred()
	const prompts: Array<string> = []
	const models = makeScriptedPiModels(async (model, context) => {
		prompts.push(extractLastUserText(context))
		if (prompts.length === 1) {
			firstCall.resolve()
			await release.promise
			return makeAssistantReply(model, null, "Here is the report.", 10, 5)
		}
		return makeAssistantReply(model, null, "Here is the March report.", 20, 7)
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
		// The model's reply ends the run before any further call, so Pi answers the message in a run of its own.
		release.resolve()
		const outcome = await running
		expect(outcome).toMatchObject({
			ok: true,
			reply: { text: "Here is the March report.", input_tokens: 30, output_tokens: 12 },
		})
		expect(prompts).toEqual(["Find the report", "Only the March one"])
		expect(
			await Effect.runPromise(steerPiDurableTurn(backend, "turn:1", "turn:1:steer:b", "Thanks")),
		).toBe("idle")
		expect(prompts).toHaveLength(2)
	} finally {
		await backend.close()
	}
})
