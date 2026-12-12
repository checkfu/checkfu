import type { AssistantMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { createStreamLoopDetector, validateModelStop } from "../src/Pi/RunValidation.ts"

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

	it("rejects truncated or malformed tool calls", () => {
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

	it("does not flag normal varied prose", () => {
		const detector = createStreamLoopDetector()
		const prose = [
			"First we inspect the schema definitions to verify all invariants hold across boundaries. ",
			"Next we run unit tests covering SSRF guards, header stripping, and bounded reads. ",
			"Then we validate prompt cache prefix stability and chunked compaction recovery. ",
			"Finally we confirm type checking and linting succeed with zero warnings.",
		]
		for (const sentence of prose) {
			expect(detector.push("text", sentence)).toEqual({ looped: false })
		}
	})
})
