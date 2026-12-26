import { defineExtension, defineTool } from "@earendil-works/pi-durable"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai"
import { createModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { allProviders } from "../src/Host/Providers.ts"
import { runPiDurableTurn } from "../src/Pi/PiDurableEngine.ts"
import {
	CUT_OFF_CALL_PROMPT,
	LENGTH_CONTINUATION_PROMPT,
	LIVE_STREAM_LOOP_OPTIONS,
	MODEL_STREAM_IDLE,
	STREAM_IDLE_ABORT_MESSAGE,
	STREAM_LOOP_ABORT_MESSAGE,
	createStreamLoopDetector,
	validateModelStop,
	withStreamLoopGuard,
} from "../src/Pi/RunValidation.ts"
import { providerFailureOf } from "../src/Providers/ProviderFailures.ts"
import { buildPiProvider, withDynamicModelLookup } from "../src/Providers/Runtime.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "../src/Testing/PiModels.ts"

const makeMessage = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: "openai-responses",
	provider: "openai",
	model: "gpt-4.1",
	usage: {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
	...overrides,
})

const makeStreamingTestModels = (
	streamHandler: (
		model: Model<Api>,
		stream: ReturnType<typeof createAssistantMessageEventStream>,
		signal?: AbortSignal,
	) => void,
) => {
	const models = createModels({
		authContext: {
			env: () => Promise.resolve("sk-stream-test"),
			fileExists: () => Promise.resolve(false),
		},
	})
	const streamImpl = (
		model: Model<Api>,
		_context: unknown,
		options?: { readonly signal?: AbortSignal },
	) => {
		const stream = createAssistantMessageEventStream()
		queueMicrotask(() => {
			streamHandler(model, stream, options?.signal)
		})
		return stream
	}
	const testAuth = {
		apiKey: {
			name: "Test API key",
			login: () => Promise.reject(new Error("unused")),
			resolve: () => Promise.resolve({ auth: { apiKey: "sk-test" }, source: "test" }),
		},
	}
	const scriptedStreams = { stream: streamImpl, streamSimple: streamImpl }
	for (const spec of allProviders()) {
		models.setProvider(
			buildPiProvider(spec, { env: {} }, { streams: scriptedStreams, auth: testAuth }),
		)
	}
	return withDynamicModelLookup(models, { env: {} })
}

describe("validateModelStop", () => {
	it("rejects empty or whitespace-only stops unless stopReason is length", () => {
		expect(validateModelStop(makeMessage({ content: [], stopReason: "stop" }))).toMatchObject({
			ok: false,
			reason: "empty_stop",
		})
		expect(
			validateModelStop(
				makeMessage({ content: [{ type: "text", text: "   \n\t " }], stopReason: "stop" }),
			),
		).toMatchObject({ ok: false, reason: "empty_stop" })
		expect(validateModelStop(makeMessage({ content: [], stopReason: "length" }))).toEqual({
			ok: true,
		})
	})

	it("accepts non-empty text, thinking, and well-formed tool calls", () => {
		expect(
			validateModelStop(
				makeMessage({ content: [{ type: "text", text: "Done." }], stopReason: "stop" }),
			),
		).toEqual({ ok: true })
		expect(
			validateModelStop(
				makeMessage({
					content: [{ type: "thinking", thinking: "Evaluating options." }],
					stopReason: "stop",
				}),
			),
		).toEqual({ ok: true })
		expect(
			validateModelStop(
				makeMessage({
					content: [
						{ type: "toolCall", id: "call_1", name: "web_search", arguments: { query: "hi" } },
					],
					stopReason: "toolUse",
				}),
			),
		).toEqual({ ok: true })
	})

	it("rejects truncated, unexecuted, or malformed tool calls", () => {
		expect(
			validateModelStop(
				makeMessage({
					content: [{ type: "toolCall", id: "call_1", name: "web_fetch", arguments: {} }],
					stopReason: "length",
				}),
			),
		).toMatchObject({ ok: false, reason: "truncated_tool_call" })

		expect(
			validateModelStop(
				makeMessage({
					content: [{ type: "toolCall", id: "call_1", name: "web_fetch", arguments: {} }],
					stopReason: "stop",
				}),
			),
		).toMatchObject({ ok: false, reason: "truncated_tool_call" })

		expect(
			validateModelStop(
				makeMessage({
					content: [{ type: "toolCall", id: "call_1", name: "   ", arguments: {} }],
					stopReason: "toolUse",
				}),
			),
		).toMatchObject({ ok: false, reason: "truncated_tool_call" })

		expect(
			validateModelStop(
				makeMessage({
					content: [
						{
							type: "toolCall",
							id: "call_1",
							name: "web_fetch",
							arguments: {},
							argumentsError: "Unexpected end of JSON input",
						},
					],
					stopReason: "toolUse",
				}),
			),
		).toMatchObject({ ok: false, reason: "truncated_tool_call" })
	})
})

describe("createStreamLoopDetector", () => {
	it("detects loops in streamed text and thinking deltas and resets cleanly", () => {
		const detector = createStreamLoopDetector({ windowChars: 1000, repeatThreshold: 4 })
		const phrase = "Wait, let me double-check that step again. "

		let triggered = false
		for (let i = 0; i < 6; i++) {
			const res = detector.push("thinking", phrase)
			if (res.looped) {
				triggered = true
				expect(res.sample).toBeDefined()
				break
			}
		}
		expect(triggered).toBe(true)

		detector.reset()
		expect(detector.push("thinking", phrase)).toEqual({ looped: false })

		let textTriggered = false
		for (const chunk of `${"I need to rethink this approach. ".repeat(5)}`.match(/.{1,7}/gu) ??
			[]) {
			if (detector.push("text", chunk).looped) {
				textTriggered = true
				break
			}
		}
		expect(textTriggered).toBe(true)
	})

	it("exempts tool_arguments streams even with heavily repetitive JSON payloads", () => {
		const detector = createStreamLoopDetector({ windowChars: 2000, repeatThreshold: 3 })
		const repeatedJson = '{"key":"value","nested":{"status":"pending","retries":0}},'

		for (let i = 0; i < 40; i++) {
			expect(detector.push("tool_arguments", repeatedJson)).toEqual({ looped: false })
		}
	})

	it("does not flag normal varied prose or single-character dividers/padding", () => {
		const detector = createStreamLoopDetector()
		const prose = [
			"First we inspect the schema definitions to verify all invariants hold across boundaries. ",
			"Next we run unit tests covering SSRF guards, header stripping, and bounded reads. ",
			"Then we validate prompt cache prefix stability and chunked compaction recovery. ",
			"Finally we confirm type checking and linting succeed with zero warnings.",
			"=".repeat(200),
			"-".repeat(200),
			"r".repeat(2000),
		]
		for (const sentence of prose) {
			expect(detector.push("text", sentence)).toEqual({ looped: false })
		}
	})

	it("does not flag a run of one character outside the Basic Multilingual Plane", () => {
		const detector = createStreamLoopDetector()
		expect(detector.push("text", `Found ${"🙂".repeat(500)}/pixel.bin`)).toEqual({ looped: false })
		for (let index = 0; index < 500; index++) {
			expect(detector.push("text", "🙂")).toEqual({ looped: false })
		}
	})
})

describe("runValidationExtension and withStreamLoopGuard live Pi wiring", () => {
	it("rejects empty non-length stops and truncated tool calls before settling as final", async () => {
		let call = 0
		const models = makeScriptedPiModels(async (model) => {
			call += 1
			if (call === 1) {
				return { ...makeAssistantReply(model, null, "", 10, 0), content: [], stopReason: "stop" }
			}
			return {
				...makeAssistantReply(model, null, "", 10, 5),
				content: [{ type: "toolCall", id: "call_trunc", name: "read", arguments: {} }],
				stopReason: "stop",
			}
		})
		const backend = await createInMemoryPiDurableBackend(models)
		try {
			const emptyOutcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "rv:empty",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Say something",
				}),
			)
			expect(emptyOutcome.ok).toBe(false)
			if (!emptyOutcome.ok && emptyOutcome.error._tag === "TurnFailed") {
				expect(emptyOutcome.error.message).toContain("no text, thinking, or tool calls")
			}

			const truncatedOutcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "rv:trunc",
					unpublishedOperationIds: [],
					turn: 2,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Call a tool",
				}),
			)
			expect(truncatedOutcome.ok).toBe(false)
			if (!truncatedOutcome.ok && truncatedOutcome.error._tag === "TurnFailed") {
				expect(truncatedOutcome.error.message).toContain("unexecuted tool call")
			}
		} finally {
			await backend.close()
		}
	})

	it("continues an empty output-limit (length) stop without tool calls via onYield", async () => {
		const seenUserPrompts: Array<string> = []
		const models = makeScriptedPiModels(async (model, context) => {
			const prompt = extractLastUserText(context)
			seenUserPrompts.push(prompt)
			if (seenUserPrompts.length === 1) {
				return { ...makeAssistantReply(model, null, "", 12, 0), content: [], stopReason: "length" }
			}
			return makeAssistantReply(model, null, "Recovered final answer after length limit.", 18, 9)
		})
		const backend = await createInMemoryPiDurableBackend(models)
		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "rv:length-continue",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Write a response",
				}),
			)
			expect(outcome.ok).toBe(true)
			if (outcome.ok && outcome.ok !== "paused") {
				expect(outcome.reply.text).toBe("Recovered final answer after length limit.")
			}
			expect(seenUserPrompts).toEqual(["Write a response", LENGTH_CONTINUATION_PROMPT])
		} finally {
			await backend.close()
		}
	})

	it("tells the model when its reply was cut off inside a tool call, and fails after two more in a row", async () => {
		const run = async (cutOff: number) => {
			const prompts: Array<string> = []
			const callsSent: Array<number> = []
			const models = makeScriptedPiModels(async (model, context) => {
				prompts.push(extractLastUserText(context))
				callsSent.push(
					context.messages.filter(
						(message) =>
							message.role === "assistant" &&
							message.content.some((block) => block.type === "toolCall"),
					).length,
				)
				return prompts.length <= cutOff
					? {
							...makeAssistantReply(model, null, "", 10, 5),
							content: [{ type: "toolCall", id: "call_cut", name: "write", arguments: {} }],
							stopReason: "length",
						}
					: makeAssistantReply(model, null, "Wrote it in parts.", 18, 9)
			})
			const backend = await createInMemoryPiDurableBackend(models)
			try {
				const outcome = await Effect.runPromise(
					runPiDurableTurn(backend, {
						operationId: "rv:cut-call",
						unpublishedOperationIds: [],
						turn: 1,
						provider: "openai",
						modelId: "gpt-4o-mini",
						system: null,
						text: "Write a long file",
					}),
				)
				return { outcome, prompts, callsSent }
			} finally {
				await backend.close()
			}
		}

		const recovered = await run(2)
		expect(recovered.outcome).toMatchObject({ ok: true, reply: { text: "Wrote it in parts." } })
		expect(recovered.prompts).toEqual([
			"Write a long file",
			CUT_OFF_CALL_PROMPT,
			CUT_OFF_CALL_PROMPT,
		])
		expect(recovered.callsSent).toEqual([0, 0, 0])

		const failed = await run(5)
		expect(failed.prompts).toHaveLength(3)
		expect(failed.outcome).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining("length limit while emitting a tool call") },
		})
	})

	it("aborts a repetitive text stream mid-flight while exempting repetitive tool-argument streams", async () => {
		let loopStreamAborted = false
		const loopModels = makeStreamingTestModels((model, stream, signal) => {
			signal?.addEventListener("abort", () => {
				loopStreamAborted = true
			})
			void (async () => {
				const partial = makeAssistantReply(model, null, "", 10, 0)
				stream.push({ type: "start", partial })
				const phrase = "Let me reconsider this exact reasoning step again. "
				for (let i = 0; i < 16; i++) {
					if (signal?.aborted === true) {
						loopStreamAborted = true
						return
					}
					stream.push({ type: "text_delta", contentIndex: 0, delta: phrase, partial })
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 1)
					})
				}
				stream.push({ type: "done", reason: "stop", message: partial })
				stream.end()
			})()
		})
		const loopBackend = await createInMemoryPiDurableBackend(loopModels)
		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(loopBackend, {
					operationId: "rv:loop",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Trigger loop",
				}),
			)
			expect(outcome.ok).toBe(false)
			if (!outcome.ok && outcome.error._tag === "TurnFailed") {
				expect(outcome.error.message).toBe(STREAM_LOOP_ABORT_MESSAGE)
			}
			// Upstream signal was aborted as soon as the loop threshold fired.
			expect(loopStreamAborted).toBe(true)
		} finally {
			await loopBackend.close()
		}

		// Tool-argument streams with heavy repetition are NOT aborted.
		const toolArgModels = makeStreamingTestModels((model, stream) => {
			const finalMsg = makeAssistantReply(model, null, "Completed after tool args.", 10, 8)
			stream.push({ type: "start", partial: finalMsg })
			const repeatedArgs = '{"row":"identical_value_repeated_many_times","count":1},'
			for (let i = 0; i < 20; i++) {
				stream.push({
					type: "toolcall_delta",
					contentIndex: 0,
					delta: repeatedArgs,
					partial: finalMsg,
				})
			}
			stream.push({
				type: "text_delta",
				contentIndex: 0,
				delta: "Completed after tool args.",
				partial: finalMsg,
			})
			stream.push({ type: "done", reason: "stop", message: finalMsg })
			stream.end()
		})
		const toolArgBackend = await createInMemoryPiDurableBackend(toolArgModels)
		try {
			const outcome = await Effect.runPromise(
				runPiDurableTurn(toolArgBackend, {
					operationId: "rv:tool-args-exempt",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "Emit repetitive tool args",
				}),
			)
			expect(outcome.ok).toBe(true)
			if (outcome.ok && outcome.ok !== "paused") {
				expect(outcome.reply.text).toBe("Completed after tool args.")
			}
		} finally {
			await toolArgBackend.close()
		}
	})

	it("ends a stream that sends nothing for the idle timeout, and leaves one that keeps sending alone", async () => {
		let stalledAborted = false
		const stalling = makeStreamingTestModels((model, stream, signal) => {
			signal?.addEventListener("abort", () => {
				stalledAborted = true
			})
			stream.push({ type: "start", partial: makeAssistantReply(model, null, "", 10, 0) })
		})
		const idleAfter = (ms: number | undefined) => () => ms
		const guarded = withStreamLoopGuard(stalling, LIVE_STREAM_LOOP_OPTIONS, idleAfter(40))
		const model = guarded.getModel("openai", "gpt-4o-mini")
		if (model === undefined) {
			throw new Error("missing test model")
		}
		const stalled = await guarded.stream(model, { messages: [] }).result()
		expect(stalled.stopReason).toBe("error")
		expect(providerFailureOf(stalled)).toMatchObject({
			error_type: MODEL_STREAM_IDLE,
			retryable: false,
			message: STREAM_IDLE_ABORT_MESSAGE,
		})
		expect(stalledAborted).toBe(true)

		const steady = makeStreamingTestModels((streamModel, stream) => {
			void (async () => {
				const reply = makeAssistantReply(streamModel, null, "slow but steady", 10, 3)
				stream.push({ type: "start", partial: reply })
				for (const word of ["slow ", "but ", "steady"]) {
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 25)
					})
					stream.push({ type: "text_delta", contentIndex: 0, delta: word, partial: reply })
				}
				stream.push({ type: "done", reason: "stop", message: reply })
				stream.end()
			})()
		})
		const steadyGuarded = withStreamLoopGuard(steady, LIVE_STREAM_LOOP_OPTIONS, idleAfter(40))
		const finished = await steadyGuarded.stream(model, { messages: [] }).result()
		expect(finished.stopReason).toBe("stop")
	})
})

it.each([
	{ text: "It costs $5.", failed: false, recover: true },
	{ text: "It costs $5.", failed: true, recover: false },
	{ text: "", failed: false, recover: false },
])(
	"preserves an answer before an empty stop only after successful tools ($text, failed=$failed)",
	async ({ text, failed, recover }) => {
		let requests = 0
		let calls = 0
		const models = makeScriptedPiModels(async (model) => {
			if (++requests > 1) {
				return makeAssistantReply(model, null, "", 10, 0)
			}
			const reply = makeAssistantReply(model, "private", text, 10, 5)
			return {
				...reply,
				stopReason: "toolUse",
				content: [
					...reply.content,
					...["one", "two"].map((id) => ({
						type: "toolCall" as const,
						id,
						name: "record",
						arguments: {},
					})),
				],
			}
		})
		const registry = createCheckfuRegistry()
		registry.install(
			defineExtension({
				name: "test.record",
				tools: [
					defineTool({
						name: "record",
						description: "Record the price",
						parameters: { type: "object", properties: {} },
						callers: ["model"],
						replay: "safe",
						execute: async () => {
							calls++
							return {
								output: [{ type: "text", text: "internal result" }],
								isError: failed && calls === 1,
							}
						},
					}),
				],
			}),
		)
		const backend = await createInMemoryPiDurableBackend(models, 1, registry)
		try {
			const turn = (n: number) =>
				Effect.runPromise(
					runPiDurableTurn(backend, {
						operationId: "rv:tool:" + n,
						unpublishedOperationIds: [],
						turn: n,
						provider: "openai",
						modelId: "gpt-4o-mini",
						system: null,
						text: "Quote and record the price.",
					}),
				)
			expect(await turn(1)).toMatchObject(recover ? { ok: true, reply: { text } } : { ok: false })
			expect(requests).toBe(2)
			expect(calls).toBe(2)
			expect(await turn(2)).toMatchObject({ ok: false })
		} finally {
			await backend.close()
		}
	},
)
