import type { AssistantMessage } from "@earendil-works/pi-ai"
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
import {
	withProviderFailure,
	withProviderStatus,
	withSpendCap,
} from "../src/Providers/ProviderFailures.ts"
import type { ProviderSpec } from "../src/Providers/Types.ts"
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

/** An operator's own endpoint: which effort levels it takes is not known. */
const ownProvider: ProviderSpec = {
	id: "own",
	name: "Own",
	source: "custom",
	defaultFormat: "openai-completions",
	formats: ["openai-completions"],
	baseUrl: "https://models.example.com/v1",
	auth: { kind: "none" },
	allowUnlistedModels: true,
	modelDefaults: { reasoning: true, contextWindow: 128_000, maxTokens: 16_384 },
}

const overflow = "maximum context length exceeded (context_length_exceeded)"

/** What the scripted model does with one summary request; `limit` is the output limit it was given. */
type ScriptedSummary =
	| string
	| { readonly error: string }
	| { readonly refuses: true }
	| { readonly spendRefused: true }
	| { readonly silent: true; readonly capped: boolean; readonly gateway: boolean }
	| { readonly thinks: number }
	| { readonly cutOff: true }
	/** Stops for length after `output` tokens, `text` written so far. */
	| { readonly cutAfter: number; readonly text: string; readonly input?: number }

/**
 * Runs three turns, the second of which nearly fills the window, so the third compacts first.
 * `more` sends further messages after it, and `compact` ends with a manual compact.
 */
const runCompactingTurns = async (
	summarize: (
		call: number,
		prompt: string,
		limit: number,
		reasoning: string | undefined,
	) => ScriptedSummary,
	{
		provider = "openai",
		modelId = "gpt-4o-mini",
		effort,
		more = 0,
		moreModelId = modelId,
		explains = true,
		compact = false,
	}: {
		provider?: string
		modelId?: string
		effort?: "low" | "high"
		more?: number
		moreModelId?: string
		explains?: boolean
		compact?: boolean
	} = {},
) => {
	const compactionCalls: Array<{
		readonly modelId: string
		readonly system: string
		readonly prompt: string
		readonly maxTokens: number | undefined
		readonly reasoning: string | undefined
	}> = []
	let turnCalls = 0
	const models = makeScriptedPiModels(
		async (model, context, _signal, options) => {
			const lastText = extractLastUserText(context)
			if (lastText.startsWith("<conversation>")) {
				compactionCalls.push({
					modelId: model.id,
					system: extractSystemText(context),
					prompt: lastText,
					maxTokens: options?.maxTokens,
					reasoning: options?.reasoning,
				})
				const limit = options?.maxTokens ?? model.maxTokens
				const summary = summarize(compactionCalls.length, lastText, limit, options?.reasoning)
				if (typeof summary === "object" && "cutAfter" in summary) {
					return {
						...makeAssistantReply(
							model,
							null,
							summary.text,
							summary.input ?? 100,
							summary.cutAfter,
						),
						stopReason: "length",
					}
				}
				if (typeof summary === "object" && "refuses" in summary) {
					return {
						...makeAssistantReply(model, null, "", 100, 5),
						content: [],
						stopReason: "error",
						rawStopReason: "refusal",
						errorMessage: "I cannot help with that.",
					}
				}
				if (typeof summary === "object" && "silent" in summary) {
					const silent: AssistantMessage = {
						...makeAssistantReply(model, null, "", 0, 0),
						content: [],
						stopReason: "error",
						errorMessage: "The model sent nothing.",
					}
					withProviderFailure(silent, {
						error_type: "model_stream_idle",
						retryable: false,
						message: "The model sent nothing.",
					})
					if (summary.gateway) {
						withProviderStatus(silent, 524)
					}
					if (summary.capped) {
						withSpendCap(silent, true)
					}
					return silent
				}
				if (typeof summary === "object" && "spendRefused" in summary) {
					const refused: AssistantMessage = {
						...makeAssistantReply(model, null, "", 0, 0),
						content: [],
						stopReason: "error",
						errorMessage: "The request was not sent.",
					}
					withProviderFailure(refused, {
						error_type: "billing_error",
						retryable: false,
						message: "The request was not sent.",
					})
					return refused
				}
				if (typeof summary === "object" && !("error" in summary)) {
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
		},
		[ownProvider],
	)
	const backend = await createInMemoryPiDurableBackend(models, 1, undefined, () => true, {
		model: (provider, modelId) => models.getModel(provider, modelId),
	})
	try {
		const run = (turn: number, text: string, model = modelId) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: `compact:${turn}`,
					unpublishedOperationIds: [],
					turn,
					provider,
					modelId: model,
					...(effort === undefined ? {} : { effort }),
					system: "Assist carefully.",
					text,
				}),
			)
		expect((await run(1, `marker-turn-1: ${"u".repeat(40_000)}`)).ok).toBe(true)
		expect((await run(2, `marker-turn-2: ${"u".repeat(40_000)}`)).ok).toBe(true)
		const last = await run(3, "Continue after compaction.")
		const outcomes = [last]
		for (let turn = 4; turn < 4 + more; turn += 1) {
			outcomes.push(await run(turn, "Go on.", moreModelId))
		}
		const compacted = compact
			? await Effect.runPromiseExit(
					changePiContext(backend, {
						_tag: "Compact",
						...(explains ? { explains: true } : {}),
					}),
				)
			: undefined
		return { last, outcomes, compacted, compactionCalls }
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

	it("does not ask twice for the same thing when the least level is sent like the agent's own", async () => {
		const { last, compactionCalls } = await runCompactingTurns(() => ({ cutOff: true }), {
			provider: "anthropic",
			modelId: "claude-fable-5-2",
			effort: "low",
		})
		expect(last.ok).toBe(false)
		expect(compactionCalls.map(({ reasoning }) => reasoning)).toEqual(["low"])
	})

	describe("when an own provider refuses a lower thinking level", () => {
		const own = { provider: "own", modelId: "thinker", effort: "high" } as const
		const levels = (calls: ReadonlyArray<{ readonly reasoning: string | undefined }>) =>
			calls.map(({ reasoning }) => reasoning)

		it("splits a text whose first summary was cut off while it was written", async () => {
			const { last, compactionCalls } = await runCompactingTurns(
				(call, _prompt, limit, reasoning) =>
					reasoning !== "high"
						? { error: "400: unsupported reasoning_effort" }
						: call === 1
							? { cutAfter: limit, text: "The user asked" }
							: call === 3
								? { cutAfter: limit, text: "The user asked" }
								: `Folded chunk #${call}.`,
				own,
			)
			expect(last.ok).toBe(true)
			expect(levels(compactionCalls)).toEqual(["high", "low", "high", "high", "high"])
		})

		it("stops when the first one was all thinking", async () => {
			const { last, compactionCalls } = await runCompactingTurns(
				(_call, _prompt, _limit, reasoning) =>
					reasoning === "high" ? { cutOff: true } : { error: "400: unsupported reasoning_effort" },
				own,
			)
			expect(last.ok).toBe(false)
			expect(JSON.stringify(last)).toContain("reached its output limit")
			expect(levels(compactionCalls)).toEqual(["high", "low"])
		})

		it("splits when the second answer says that the text does not fit", async () => {
			const { last, compactionCalls } = await runCompactingTurns(
				(call) =>
					call === 1
						? { cutOff: true }
						: call === 2
							? { error: overflow }
							: `Folded chunk #${call}.`,
				own,
			)
			expect(last.ok).toBe(true)
			expect(compactionCalls).toHaveLength(4)
		})

		it.each([
			["ends", true, false, false, 2],
			["ends", true, true, false, 2],
			["splits", false, false, true, 4],
		])(
			"%s when the second request gets no answer, under a spend cap: %s, gateway timeout: %s",
			async (_, capped, gateway, ok, requests) => {
				const { last, compactionCalls } = await runCompactingTurns(
					(call, _prompt, limit) =>
						call === 1
							? { cutAfter: limit, text: "The user asked" }
							: call === 2
								? { silent: true, capped, gateway }
								: `Folded chunk #${call}.`,
					own,
				)
				expect(last.ok).toBe(ok)
				expect(compactionCalls).toHaveLength(requests)
			},
		)

		it("ends at once when a spend limit refuses the second request", async () => {
			const { last, compactionCalls } = await runCompactingTurns(
				(call, _prompt, limit) =>
					call === 1 ? { cutAfter: limit, text: "The user asked" } : { spendRefused: true },
				own,
			)
			expect(last.ok).toBe(false)
			expect(compactionCalls).toHaveLength(2)
		})
	})

	it("halves without a second request when the window was full and nothing was written", async () => {
		const { last, compactionCalls } = await runCompactingTurns(
			(call) =>
				call === 1 ? { cutAfter: 0, text: "", input: 1_050_000 } : `Folded chunk #${call}.`,
			{ modelId: "gpt-5.5", effort: "high" },
		)
		expect(last.ok).toBe(true)
		expect(compactionCalls.map(({ reasoning }) => reasoning)).toEqual(["high", "high", "high"])
		expect(compactionCalls[1]?.prompt.length).toBeLessThan(compactionCalls[0]?.prompt.length ?? 0)
	})

	it("halves a text whose summary the window cut off", async () => {
		const { last, compactionCalls } = await runCompactingTurns((call) =>
			call === 1 ? { cutAfter: 900, text: "" } : `Folded chunk #${call}.`,
		)
		expect(last.ok).toBe(true)
		expect(compactionCalls).toHaveLength(3)
	})

	it("halves a text whose summary is longer than the model may write", async () => {
		const { last, compactionCalls } = await runCompactingTurns(
			(call, _prompt, limit) =>
				call === 1 ? { cutAfter: limit, text: "The user asked" } : `Folded chunk #${call}.`,
			{ provider: "openrouter", modelId: "openai/gpt-4o-2024-05-13" },
		)
		expect(last.ok).toBe(true)
		expect(compactionCalls.map(({ maxTokens }) => maxTokens)).toEqual([4096, 4096, 4096])
	})

	it("asks at most twice per item, less one, and once more for less thinking", async () => {
		const items = (prompt: string) => prompt.match(/^\[(User|Assistant)\]: /gmu)?.length ?? 0
		const { last, compactionCalls } = await runCompactingTurns(
			(call, prompt, limit) =>
				items(prompt) > 1 ? { cutAfter: limit, text: "The user asked" } : `Item #${call}.`,
			{ modelId: "gpt-5.5", effort: "high" },
		)
		expect(last.ok).toBe(true)
		const all = items(compactionCalls[0]?.prompt ?? "")
		expect(all).toBeGreaterThan(1)
		expect(compactionCalls).toHaveLength(2 * all - 1 + 1)
	})

	it("ends after the smallest text when every summary is cut off while writing", async () => {
		const { last, compactionCalls } = await runCompactingTurns((_call, _prompt, limit) => ({
			cutAfter: limit,
			text: "The user asked",
		}))
		expect(last.ok).toBe(false)
		const sizes = compactionCalls.map(({ prompt }) => prompt.length)
		expect(sizes).toEqual([...sizes].sort((a, b) => b - a))
		expect(sizes.at(-1)).toBeLessThan(1000)
		expect(sizes.length).toBeLessThanOrEqual(8)
	})

	it("recovers with the next message once a summary fits the limit", async () => {
		const stuck = 2
		const { outcomes, compactionCalls } = await runCompactingTurns(
			(call) => (call <= stuck * 2 ? { cutOff: true } : { thinks: 20_000 }),
			{ modelId: "gpt-5.5", effort: "high", more: stuck },
		)
		expect(outcomes.map(({ ok }) => ok)).toEqual([false, false, true])
		expect(compactionCalls.at(-1)?.maxTokens).toBe(32_000)
	})

	it("summarizes a stuck session with a manual compact in the same way", async () => {
		const { last, compacted, compactionCalls } = await runCompactingTurns(
			(call) => (call <= 2 ? { cutOff: true } : { thinks: 40_000 }),
			{ modelId: "gpt-5.5", effort: "high", compact: true },
		)
		expect(last.ok).toBe(false)
		expect(compacted).toMatchObject({ _tag: "Success", value: "changed" })
		expect(compactionCalls.slice(2).map(({ reasoning }) => reasoning)).toEqual(["high", undefined])
	})

	it.each<readonly [string, ScriptedSummary, ReadonlyArray<string>, boolean]>([
		[
			"used up its limit",
			{ cutOff: true },
			["output limit", "Send the message again", "another model", "reset-context"],
			false,
		],
		[
			"did not fit",
			{ error: overflow },
			["did not fit", "larger context window", "reset-context"],
			false,
		],
		[
			"was refused by the model",
			{ refuses: true },
			["The model refused to write it.", "another model", "reset-context"],
			false,
		],
		[
			"was refused by the provider",
			{ error: '401: {"error":{"message":"Incorrect API key sk-abcdef123456"}}' },
			["OpenAI returned 401: Incorrect API key [redacted]", "once this is resolved"],
			false,
		],
		[
			"met an overloaded provider",
			{ error: "529: Overloaded" },
			["OpenAI returned 529", "Send the message again."],
			true,
		],
	])(
		"says that the summary %s, in the turn and in a compact",
		async (_, summary, says, repeatable) => {
			const { last, compacted } = await runCompactingTurns(() => summary, { compact: true })
			expect(last).toMatchObject({
				ok: false,
				error: {
					_tag: "TurnFailed",
					error_type: "model_request_failed_error",
					terminal: false,
					message: expect.stringContaining("the summary of its older messages failed."),
				},
			})
			const text = JSON.stringify(last)
			for (const part of says) {
				expect(text).toContain(part)
			}
			expect(text).not.toContain("sk-abcdef123456")
			expect(text).not.toContain("summary_failed")
			expect(compacted).toMatchObject({
				_tag: "Success",
				value: {
					_tag: "SummaryFailed",
					repeatable,
					message: expect.stringContaining("The summary of the older messages failed."),
				},
			})
		},
	)

	it("fails a compact without its reason for a caller that does not ask for one", async () => {
		const { compacted } = await runCompactingTurns(() => ({ cutOff: true }), {
			compact: true,
			explains: false,
		})
		expect(compacted?._tag).toBe("Failure")
	})

	it("answers the next message once the session is on another model, as the error says", async () => {
		const { outcomes, compactionCalls } = await runCompactingTurns(
			(call) => (call === 1 ? { cutOff: true } : "What was said."),
			{ more: 1, moreModelId: "gpt-4.1" },
		)
		expect(outcomes.map(({ ok }) => ok)).toEqual([false, true])
		expect(compactionCalls.map(({ modelId }) => modelId)[0]).toBe("gpt-4o-mini")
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
