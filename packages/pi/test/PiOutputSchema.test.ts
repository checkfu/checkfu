import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { gradeReply } from "../src/Pi/PiOutputSchema.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

const schema = {
	type: "object",
	properties: { answer: { type: "number" } },
	required: ["answer"],
	additionalProperties: false,
}

const turn = (operationId: string, turnNumber: number, retries?: number) => ({
	operationId,
	unpublishedOperationIds: [],
	turn: turnNumber,
	provider: "openai",
	modelId: "gpt-4o-mini",
	system: null,
	text: "What is six times seven?",
	...(retries === undefined ? {} : { output: { schema, retries } }),
})

const scripted = (replies: ReadonlyArray<string>) => {
	const prompts: Array<string> = []
	const models = makeScriptedPiModels(async (model, context) => {
		prompts.push(extractLastUserText(context))
		return makeAssistantReply(model, null, replies[prompts.length - 1] ?? "unscripted", 10, 5)
	})
	return { models, prompts }
}

describe("gradeReply", () => {
	it("reads the value itself or one fenced block, and names what does not match", () => {
		expect(gradeReply('{"answer": 42}', schema)).toEqual({
			status: "valid",
			value: { answer: 42 },
			errors: [],
		})
		expect(gradeReply('Here it is:\n```json\n{"answer": 42}\n```', schema)).toMatchObject({
			status: "valid",
			value: { answer: 42 },
		})
		expect(gradeReply("forty-two", schema)).toEqual({
			status: "invalid",
			value: null,
			errors: ["The reply is not valid JSON."],
		})
		const wrong = gradeReply('{"answer": "42"}', schema)
		expect(wrong.status).toBe("invalid")
		expect(wrong.value).toBeNull()
		expect(wrong.errors[0]).toContain("/answer")
	})
})

describe("a turn with an output schema", () => {
	it("sends a reply that does not match back with its errors, in the same turn, and returns the parsed value", async () => {
		const { models, prompts } = scripted(["forty-two", '{"answer": 42}'])
		const backend = await createInMemoryPiDurableBackend(models)
		try {
			const outcome = await Effect.runPromise(runPiDurableTurn(backend, turn("os:fix", 1, 2)))
			expect(outcome.ok).toBe(true)
			if (outcome.ok === true) {
				expect(outcome.reply.text).toBe('{"answer": 42}')
				expect(outcome.reply.output).toEqual({
					status: "valid",
					value: { answer: 42 },
					attempts: 2,
					errors: [],
				})
			}
			expect(prompts).toHaveLength(2)
			expect(prompts[0]).toContain(JSON.stringify(schema))
			expect(prompts[1]).toContain("correction 1 of 2")
			expect(prompts[1]).toContain("The reply is not valid JSON.")
		} finally {
			await backend.close()
		}
	})

	it("stops correcting after its retries and grades the last reply invalid", async () => {
		const { models, prompts } = scripted(["one", "two", "three"])
		const backend = await createInMemoryPiDurableBackend(models)
		try {
			const outcome = await Effect.runPromise(runPiDurableTurn(backend, turn("os:spent", 1, 1)))
			expect(prompts).toHaveLength(2)
			expect(outcome.ok === true && outcome.reply.output).toEqual({
				status: "invalid",
				value: null,
				attempts: 2,
				errors: ["The reply is not valid JSON."],
			})
		} finally {
			await backend.close()
		}
	})

	it("leaves a later turn without a schema alone", async () => {
		const { models, prompts } = scripted(['{"answer": 42}', "plain words"])
		const backend = await createInMemoryPiDurableBackend(models)
		try {
			const first = await Effect.runPromise(runPiDurableTurn(backend, turn("turn:1", 1, 3)))
			expect(first.ok === true && first.reply.output?.status).toBe("valid")
			const second = await Effect.runPromise(runPiDurableTurn(backend, turn("turn:2", 2)))
			expect(second.ok).toBe(true)
			if (second.ok === true) {
				expect(second.reply.text).toBe("plain words")
				expect(second.reply.output).toBeUndefined()
			}
			expect(prompts).toHaveLength(2)
			expect(prompts[1]).toBe("What is six times seven?")
		} finally {
			await backend.close()
		}
	})
})
