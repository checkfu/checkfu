import type { Api, AssistantMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import {
	DEFAULT_REFUSAL_TEXT,
	isRefusalAssistantMessage,
	isWireFormatRefusalStopReason,
	normalizeRefusalAssistantMessage,
} from "../src/Providers/Refusals.ts"

const makeAssistantMessage = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
	role: "assistant",
	content: [],
	api: "openai-responses",
	provider: "openai",
	model: "gpt-5.4-mini",
	usage: {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "error",
	timestamp: 1000,
	...overrides,
})

describe("Provider refusal guards", () => {
	it("recognizes provider-specific wire refusal stop reasons and ignores normal stops", () => {
		const cases: ReadonlyArray<readonly [Api, string | undefined, boolean]> = [
			["anthropic-messages", "refusal", true],
			["anthropic-messages", "sensitive", true],
			["anthropic-messages", "end_turn", false],
			["anthropic-messages", "content_filter", false],
			["openai-responses", "refusal", true],
			["openai-responses", "incomplete.content_filter", true],
			["openai-responses", "content_filter", false],
			["openai-responses", "completed", false],
			["openai-completions", "refusal", true],
			["openai-completions", "content_filter", true],
			["openai-completions", "stop", false],
			["openai-completions", "length", false],
			["openai-responses", undefined, false],
		]

		for (const [api, reason, expected] of cases) {
			expect(isWireFormatRefusalStopReason(api, reason), `${api}:${String(reason)}`).toBe(expected)
		}

		expect(
			isRefusalAssistantMessage(
				makeAssistantMessage({ api: "anthropic-messages", rawStopReason: "refusal" }),
			),
		).toBe(true)
		expect(
			isRefusalAssistantMessage(
				makeAssistantMessage({ api: "anthropic-messages", rawStopReason: "end_turn" }),
			),
		).toBe(false)
	})

	it("preserves explicit OpenAI refusal text and falls back to DEFAULT_REFUSAL_TEXT otherwise", () => {
		let fallbacks = 0
		const explicitOpenAi = normalizeRefusalAssistantMessage(
			makeAssistantMessage({
				api: "openai-responses",
				rawStopReason: "refusal",
				errorMessage: "raw error",
				content: [{ type: "text", text: "I cannot assist with that request." }],
			}),
			() => {
				fallbacks += 1
			},
		)
		expect(explicitOpenAi.stopReason).toBe("stop")
		expect(explicitOpenAi.errorMessage).toBeUndefined()
		expect(explicitOpenAi.content).toEqual([
			{ type: "text", text: "I cannot assist with that request." },
		])
		expect(fallbacks).toBe(0)

		// Content filter and Anthropic refusals always replace content with DEFAULT_REFUSAL_TEXT.
		const filtered = normalizeRefusalAssistantMessage(
			makeAssistantMessage({
				api: "openai-completions",
				rawStopReason: "content_filter",
				content: [{ type: "text", text: "partial unsafe output" }],
			}),
			() => {
				fallbacks += 1
			},
		)
		expect(filtered.stopReason).toBe("stop")
		expect(filtered.content).toEqual([{ type: "text", text: DEFAULT_REFUSAL_TEXT }])
		expect(fallbacks).toBe(1)

		const anthropicRefusal = normalizeRefusalAssistantMessage(
			makeAssistantMessage({
				api: "anthropic-messages",
				rawStopReason: "refusal",
				content: [{ type: "text", text: "internal refusal fragment" }],
			}),
			() => {
				fallbacks += 1
			},
		)
		expect(anthropicRefusal.stopReason).toBe("stop")
		expect(anthropicRefusal.content).toEqual([{ type: "text", text: DEFAULT_REFUSAL_TEXT }])
		expect(fallbacks).toBe(2)
	})
})
