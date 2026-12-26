import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import {
	COMPACTION_MAX_TAIL_TOKENS,
	COMPACTION_SYSTEM_PROMPT,
	clipCompactionItem,
	compactionTailBudgetTokens,
	maxChunkCharsForWindow,
	serializeCompactionMessages,
} from "../src/Pi/Compaction.ts"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import { changePiContext } from "../src/Pi/PiTurnHistory.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import {
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

describe("clipCompactionItem", () => {
	it("returns short text unchanged and clips oversized text with an explicit marker", () => {
		expect(clipCompactionItem("short text", 50)).toBe("short text")

		const long = "a".repeat(500)
		const clipped = clipCompactionItem(long, 120)
		expect(clipped.length).toBeLessThanOrEqual(120)
		expect(clipped).toMatch(/\n\.\.\.\[truncated \d+ chars\]$/u)
	})
})

describe("model-derived compaction budgets", () => {
	it("derives kept-tail and chunk budgets directly from the model's context window", () => {
		expect(compactionTailBudgetTokens(16_000)).toBe(4800)
		expect(compactionTailBudgetTokens(128_000)).toBe(COMPACTION_MAX_TAIL_TOKENS)

		const smallChunk = maxChunkCharsForWindow(16_000, 2000)
		const largeChunk = maxChunkCharsForWindow(128_000, 16_384)
		expect(smallChunk).toBeGreaterThanOrEqual(4000)
		expect(largeChunk).toBeGreaterThan(smallChunk * 5)
	})

	it("peels a prior Pi compaction summary head into initialSummary when serializing messages", () => {
		const serialized = serializeCompactionMessages([
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nEarlier goals and constraints.\n</summary>",
					},
				],
				timestamp: 1,
			},
			{
				role: "user",
				content: [{ type: "text", text: "Follow-up task" }],
				timestamp: 2,
			},
		])
		expect(serialized.initialSummary).toBe("Earlier goals and constraints.")
		expect(serialized.entries).toEqual([{ role: "User", content: "Follow-up task" }])
	})
})

const overflow = "maximum context length exceeded (context_length_exceeded)"

/** Runs three turns, the second of which nearly fills the window, so the third compacts first. */
const runCompactingTurns = async (
	summarize: (call: number) => string | { error: string } | { thinks: number } | { cutOff: true },
	{ modelId = "gpt-4o-mini", effort }: { modelId?: string; effort?: "high" } = {},
) => {
	const compactionCalls: Array<{
		readonly modelId: string
		readonly system: string
		readonly prompt: string
		readonly maxTokens: number | undefined
		readonly reasoning: string | undefined
	}> = []
	let turnCalls = 0
	const models = makeScriptedPiModels(async (model, context, _signal, options) => {
		const lastText = extractLastUserText(context)
		if (lastText.startsWith("<conversation>")) {
			compactionCalls.push({
				modelId: model.id,
				system: extractSystemText(context),
				prompt: lastText,
				maxTokens: options?.maxTokens,
				reasoning: options?.reasoning,
			})
			const summary = summarize(compactionCalls.length)
			if (typeof summary === "object" && !("error" in summary)) {
				const limit = options?.maxTokens ?? model.maxTokens
				return "cutOff" in summary || (options?.reasoning === "high" && summary.thinks >= limit)
					? {
							...makeAssistantReply(model, null, "", 100, limit),
							content: [{ type: "thinking", thinking: "Let me see." }],
							stopReason: "length",
						}
					: makeAssistantReply(model, null, "What was said.", 120, 24)
			}
			return typeof summary === "string"
				? makeAssistantReply(model, null, summary, 120, 24)
				: {
						...makeAssistantReply(model, null, "", 100, 0),
						content: [],
						stopReason: "error",
						errorMessage: summary.error,
					}
		}
		turnCalls += 1
		const inputTokens = turnCalls === 2 ? model.contextWindow - 8000 : 8000
		return makeAssistantReply(
			model,
			null,
			`reply-${turnCalls}: ${"r".repeat(40_000)}`,
			inputTokens,
			1500,
		)
	})
	const backend = await createInMemoryPiDurableBackend(models, 1, undefined, () => true, {
		model: (provider, modelId) => models.getModel(provider, modelId),
	})
	try {
		const run = (turn: number, text: string) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: `compact:${turn}`,
					unpublishedOperationIds: [],
					turn,
					provider: "openai",
					modelId,
					...(effort === undefined ? {} : { effort }),
					system: "Assist carefully.",
					text,
				}),
			)
		expect((await run(1, `marker-turn-1: ${"u".repeat(40_000)}`)).ok).toBe(true)
		expect((await run(2, `marker-turn-2: ${"u".repeat(40_000)}`)).ok).toBe(true)
		return { last: await run(3, "Continue after compaction."), compactionCalls }
	} finally {
		await backend.close()
	}
}

describe("boundedCompactionExtension live Pi wiring", () => {
	it("halves overflow-rejected compaction chunks on the same model with anti-injection prompt and folds summaries forward", async () => {
		const { last, compactionCalls } = await runCompactingTurns((call) =>
			call === 1 ? { error: overflow } : `Folded chunk #${call}: preserved markers.`,
		)
		expect(last.ok).toBe(true)

		// 1 initial rejected chunk + 2 halved sub-chunks folded forward.
		expect(compactionCalls.length).toBeGreaterThanOrEqual(3)
		for (const call of compactionCalls) {
			expect(call.modelId).toBe("gpt-4o-mini")
			expect(call.system).toBe(COMPACTION_SYSTEM_PROMPT)
		}
		// Initial chunk clipped huge entries with explicit truncation markers.
		expect(compactionCalls[0]?.prompt).toContain("...[truncated")
		// Second halved sub-chunk folds the summary returned by the first halved sub-chunk.
		expect(compactionCalls[2]?.prompt).toContain("<previous_summary>")
		expect(compactionCalls[2]?.prompt).toContain("Folded chunk #2")
	})

	it("halves down to one shortened item, then stops when the model still rejects it", async () => {
		const { last, compactionCalls } = await runCompactingTurns(() => ({ error: overflow }))
		expect(last.ok).toBe(false)
		const sizes = compactionCalls.map(({ prompt }) => prompt.length)
		expect(sizes).toEqual([...sizes].sort((a, b) => b - a))
		expect(sizes.at(-1)).toBeLessThan(1000)
	})

	it("gives a summary the output limit of an answer, thinking included", async () => {
		const { last, compactionCalls } = await runCompactingTurns(() => ({ thinks: 20_000 }), {
			modelId: "gpt-5.5",
			effort: "high",
		})
		expect(last.ok).toBe(true)
		expect(compactionCalls.map(({ maxTokens, reasoning }) => [maxTokens, reasoning])).toEqual([
			[32_000, "high"],
		])
	})

	it("asks once more with the least thinking when thinking uses up the limit, for the same text", async () => {
		const { last, compactionCalls } = await runCompactingTurns(() => ({ thinks: 40_000 }), {
			modelId: "gpt-5.5",
			effort: "high",
		})
		expect(last.ok).toBe(true)
		expect(compactionCalls.map(({ reasoning }) => reasoning)).toEqual(["high", undefined])
		expect(compactionCalls[1]?.prompt).toBe(compactionCalls[0]?.prompt)
	})

	it("stops when the second answer reaches the limit too", async () => {
		const { last, compactionCalls } = await runCompactingTurns(() => ({ cutOff: true }), {
			modelId: "gpt-5.5",
			effort: "high",
		})
		expect(last.ok).toBe(false)
		expect(compactionCalls).toHaveLength(2)
	})

	it("does not halve a chunk the model fails for another reason", async () => {
		const { compactionCalls } = await runCompactingTurns(() => ({ error: "invalid request" }))
		expect(compactionCalls).toHaveLength(1)
	})
})

it("says a compact changed nothing when a reset dropped its summary", async () => {
	const writing = Deferred.makeUnsafe<void>()
	const release = Deferred.makeUnsafe<void>()
	const models = makeScriptedPiModels(async (model, context) => {
		if (JSON.stringify(context.messages).includes("Keep the color.")) {
			Deferred.doneUnsafe(writing, Effect.void)
			await Effect.runPromise(Deferred.await(release))
			return makeAssistantReply(model, null, "SUMMARY", 10, 5)
		}
		return makeAssistantReply(model, null, "Noted.", 10, 5)
	})
	const backend = await createInMemoryPiDurableBackend(models)
	try {
		for (let turn = 1; turn <= 7; turn += 1) {
			await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: `turn:${turn}`,
					unpublishedOperationIds: [],
					turn,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "filler words ".repeat(1200),
				}),
			)
		}
		const compact = Effect.runPromise(
			changePiContext(backend, { _tag: "Compact", instructions: "Keep the color." }),
		)
		await Effect.runPromise(Deferred.await(writing))
		expect(
			await Effect.runPromise(changePiContext(backend, { _tag: "Reset", summary: "Start here." })),
		).toBe("changed")
		Deferred.doneUnsafe(release, Effect.void)
		expect(await compact).toBe("unchanged")
	} finally {
		Deferred.doneUnsafe(release, Effect.void)
		await backend.close()
	}
}, 20_000)
