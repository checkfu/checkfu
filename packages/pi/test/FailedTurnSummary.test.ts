import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeAssistantReply, makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const HISTORY = 26

/** A session whose history fills the model's window: not even a short message fits any more. `broken` breaks off every answer, `reads` asks for that many large files first. */
const setUp = async () => {
	const provider = { broken: false, reads: 0, window: Number.POSITIVE_INFINITY }
	const summaries: Array<string> = []
	const answered: Array<string> = []
	const models = makeScriptedPiModels(async (model, context) => {
		const body = JSON.stringify(context.messages)
		const reply = makeAssistantReply(model, null, "ok", 10, 1)
		const failed = (errorMessage: string) => ({
			...reply,
			content: [],
			stopReason: "error" as const,
			errorMessage,
		})
		if (body.length > provider.window) {
			return failed("400 Your input exceeds the context window of this model.")
		}
		if (body.includes("<conversation>")) {
			summaries.push(body)
			return makeAssistantReply(model, null, `summary-${summaries.length}.`, 10, 1)
		}
		answered.push(body)
		if (provider.reads > 0) {
			provider.reads--
			return {
				...reply,
				stopReason: "toolUse",
				content: [
					{ type: "toolCall", id: `tc_${provider.reads}`, name: "read_file", arguments: {} },
				],
			}
		}
		return provider.broken ? failed("terminated") : reply
	})
	const registry = createCheckfuRegistry()
	registry.install(
		defineExtension({
			name: "test.read",
			tools: [
				defineTool({
					name: "read_file",
					description: "Read a file",
					parameters: { type: "object", properties: {} },
					callers: ["model"],
					replay: "safe",
					execute: async () => ({
						output: [{ type: "text", text: `failed-turn-file ${"f".repeat(45_000)}` }],
					}),
				}),
			],
		}),
	)
	const backend = await createInMemoryPiDurableBackend(models, 1, registry, () => true, {
		model: (name, modelId) => models.getModel(name, modelId),
	})
	let turn = 0
	let unpublished: ReadonlyArray<string> = []
	const send = async (text: string) => {
		turn++
		const operationId = `op:${turn}`
		const outcome = await Effect.runPromise(
			runPiDurableTurn(backend, {
				operationId,
				unpublishedOperationIds: unpublished,
				turn,
				provider: "openai",
				modelId: "gpt-4o-mini",
				system: null,
				text,
			}),
		)
		unpublished = outcome.ok === true ? [] : [...unpublished, operationId]
		return outcome.ok
	}
	for (let index = 1; index <= HISTORY; index++) {
		expect(await send(`published-${index}. ${"x".repeat(15_000)}`)).toBe(true)
	}
	expect(summaries).toHaveLength(0)
	provider.window = answered.at(-1)?.length ?? 0
	return { provider, summaries, answered, send, close: () => backend.close() }
}

const count = (text: string | undefined, part: string): number =>
	(text ?? "").split(part).length - 1

describe("a summary made in a turn that fails", () => {
	it("is paid for once, and the session answers when the provider is back", async () => {
		const session = await setUp()
		try {
			session.provider.broken = true
			expect(await session.send(`failed-1. ${"y".repeat(15_000)}`)).toBe(false)
			const paid = session.summaries.length
			expect(paid).toBeGreaterThan(0)
			expect(await session.send("failed-2.")).toBe(false)
			expect(await session.send("failed-3.")).toBe(false)
			session.provider.broken = false
			expect(await session.send("back again.")).toBe(true)
			expect(session.summaries).toHaveLength(paid)

			const context = session.answered.at(-1)
			expect(count(context, `summary-${paid}.`)).toBe(1)
			expect(count(context, `published-${HISTORY}.`)).toBe(1)
			expect(count(context, "published-1.")).toBe(0)
			expect(count(context, "failed-")).toBe(0)
		} finally {
			await session.close()
		}
	})

	it("is dropped when it covers the failed turn's own work, and the one before it is kept", async () => {
		const session = await setUp()
		try {
			session.provider.reads = 9
			session.provider.broken = true
			expect(await session.send(`failed-1. ${"y".repeat(15_000)}`)).toBe(false)
			const own = session.summaries.findIndex((asked) => asked.includes("failed-1."))
			expect(own).toBeGreaterThan(0)

			session.provider.broken = false
			const paid = session.summaries.length
			expect(await session.send("back again.")).toBe(true)
			expect(session.summaries).toHaveLength(paid)
			const context = session.answered.at(-1)
			expect(count(context, `summary-${own}.`)).toBe(1)
			for (let index = own + 1; index <= paid; index++) {
				expect(count(context, `summary-${index}.`)).toBe(0)
			}
			expect(count(context, `published-${HISTORY}.`)).toBe(1)
			expect(count(context, "published-1.")).toBe(0)
			expect(count(context, "failed-")).toBe(0)
		} finally {
			await session.close()
		}
	})
})
