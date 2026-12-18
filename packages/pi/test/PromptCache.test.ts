import type { Api, Message, Model } from "@earendil-works/pi-ai"
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text"
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript"
import { describe, expect, it } from "vitest"
import { PI_HARNESS_SETTINGS } from "../src/Pi/PiContextBudget.ts"
import {
	DYNAMIC_SESSION_CONTEXT_SECTION,
	PROMPT_CACHE_RETENTION,
	hashPromptPrefix,
	injectDynamicSystemContext,
	serializeStablePromptPrefix,
	splitCollapsedSystemPayload,
} from "../src/Pi/PromptCache.ts"

const makeStaticHead = (instructions: string, timestamp: number): Message => ({
	role: "system",
	content: "You have a durable workspace in /workspace.",
	sections: {
		codemode: "<codemode>\nTools available.\n</codemode>",
		instructions: `<instructions>\n${instructions}\n</instructions>`,
	},
	toolsAdded: [
		{
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		},
	],
	timestamp,
})

describe("PromptCache Pi hook wiring", () => {
	it("enables long cache retention in Pi harness stream settings", () => {
		expect(PROMPT_CACHE_RETENTION).toBe("long")
		expect(PI_HARNESS_SETTINGS.stream.cacheRetention).toBe("long")
	})

	it("leaves model retries to Checkfu, which counts each attempt, and none to the provider's SDK", () => {
		expect(PI_HARNESS_SETTINGS.stream.maxRetries).toBe(0)
		expect(PI_HARNESS_SETTINGS.retry).toEqual({ enabled: false, maxRetries: 0 })
	})

	it("keeps the static cached prefix byte-identical across two different runs of one agent version", () => {
		const agentInstructions = "You are a Checkfu software agent. Follow repository invariants."

		const run1Base: ReadonlyArray<Message> = [
			makeStaticHead(agentInstructions, 1_700_000_001_000),
			{ role: "user", content: [{ type: "text", text: "Hello from session A" }], timestamp: 10 },
		]
		const run2Base: ReadonlyArray<Message> = [
			makeStaticHead(agentInstructions, 1_700_099_999_000),
			{
				role: "user",
				content: [{ type: "text", text: "Different prompt in session B" }],
				timestamp: 20,
			},
		]

		const dynamicA = "Session ID: sess_A\nTimestamp: 2026-12-11T00:00:00Z\nMounts: /mnt/a"
		const dynamicB = "Session ID: sess_B\nTimestamp: 2026-12-12T12:34:56Z\nMounts: /mnt/b"
		const run1Messages = injectDynamicSystemContext(run1Base, dynamicA, 1_700_000_001_500)
		const run2Messages = injectDynamicSystemContext(run2Base, dynamicB, 1_700_099_999_500)

		const prefix1 = serializeStablePromptPrefix(run1Messages.slice(0, 1))
		const prefix2 = serializeStablePromptPrefix(run2Messages.slice(0, 1))
		expect(prefix1).toBe(prefix2)
		expect(hashPromptPrefix(prefix1)).toBe(hashPromptPrefix(prefix2))

		// Dynamic context lands strictly after the static head and stays at the tail even after pi-ai collapses system messages.
		const collapsedA = getCurrentSystemMessage([...run1Messages])
		const collapsedB = getCurrentSystemMessage([...run2Messages])
		expect(collapsedA?.role).toBe("system")
		expect(collapsedB?.role).toBe("system")
		if (collapsedA?.role !== "system" || collapsedB?.role !== "system") {
			throw new Error("Expected leading collapsed system message")
		}
		const renderedA = getSystemMessageText(collapsedA)
		const renderedB = getSystemMessageText(collapsedB)
		expect(renderedA.endsWith(`\n\n${dynamicA}`)).toBe(true)
		expect(renderedB.endsWith(`\n\n${dynamicB}`)).toBe(true)
		expect(renderedA.slice(0, renderedA.length - dynamicA.length - 2)).toBe(
			renderedB.slice(0, renderedB.length - dynamicB.length - 2),
		)

		const dynMsgA = run1Messages[1]
		expect(dynMsgA?.role).toBe("system")
		if (dynMsgA?.role === "system") {
			expect(dynMsgA.sections?.[DYNAMIC_SESSION_CONTEXT_SECTION]).toBe(dynamicA)
		}

		// A new agent version changes the static prefix hash.
		const nextVersion = [makeStaticHead("Updated instructions v2.", 1_700_100_000_000)]
		expect(hashPromptPrefix(serializeStablePromptPrefix(nextVersion))).not.toBe(
			hashPromptPrefix(prefix1),
		)
	})

	it("keeps dynamic session context pinned at a fixed index across multi-turn history", () => {
		const staticHead = makeStaticHead("Stable instructions.", 1000)
		const dynamic = "Mounts: /mnt/repo-a"

		const turn1 = injectDynamicSystemContext(
			[staticHead, { role: "user", content: [{ type: "text", text: "Turn 1" }], timestamp: 1 }],
			dynamic,
			100,
		)
		const turn2 = injectDynamicSystemContext(
			[
				staticHead,
				{ role: "user", content: [{ type: "text", text: "Turn 1" }], timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "Reply 1" }],
					api: "openai-responses",
					provider: "openai",
					model: "gpt-4o-mini",
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: [{ type: "text", text: "Turn 2" }], timestamp: 3 },
			],
			dynamic,
			100,
		)

		// Turn 1's entire prefix [staticHead, dynamic, user_1] is an exact prefix of Turn 2.
		expect(turn1.map((m) => m.role)).toEqual(["system", "system", "user"])
		expect(turn2.map((m) => m.role)).toEqual(["system", "system", "user", "assistant", "user"])
		expect(turn2.slice(0, turn1.length)).toEqual(turn1)
	})

	it("splits collapsed Anthropic and OpenAI system payloads into a cached static head and dynamic tail", () => {
		const anthropicModel = {
			id: "test-anthropic-model",
			name: "Test Anthropic Model",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200_000,
			maxTokens: 8192,
		} satisfies Model<Api>
		const openaiResponsesModel = {
			id: "test-openai-model",
			name: "Test OpenAI Model",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		} satisfies Model<Api>
		const openaiCompletionsModel = {
			...openaiResponsesModel,
			api: "openai-completions",
		} satisfies Model<Api>

		const staticText = "Workspace prompt.\n\n<instructions>\nStable agent head.\n</instructions>"
		const dynamicText = "Session mounts: /mnt/docs\nRun timestamp: 2026-12-12T00:00:00Z"

		const splitAnthropic = splitCollapsedSystemPayload(
			anthropicModel,
			{
				model: anthropicModel.id,
				system: [
					{
						type: "text",
						text: `${staticText}\n\n${dynamicText}`,
						cache_control: { type: "ephemeral", ttl: "1h" },
					},
				],
				messages: [{ role: "user", content: "hi" }],
			},
			dynamicText,
		)
		expect(splitAnthropic?.system).toEqual([
			{
				type: "text",
				text: staticText,
				cache_control: { type: "ephemeral", ttl: "1h" },
			},
			{
				type: "text",
				text: dynamicText,
			},
		])

		const splitResponses = splitCollapsedSystemPayload(
			openaiResponsesModel,
			{
				model: openaiResponsesModel.id,
				input: [
					{ role: "system", content: `${staticText}\n\n${dynamicText}` },
					{ role: "user", content: [{ type: "input_text", text: "hi" }] },
				],
			},
			dynamicText,
		)
		expect(splitResponses?.input).toEqual([
			{ role: "system", content: staticText },
			{ role: "system", content: dynamicText },
			{ role: "user", content: [{ type: "input_text", text: "hi" }] },
		])

		const splitCompletions = splitCollapsedSystemPayload(
			openaiCompletionsModel,
			{
				model: openaiCompletionsModel.id,
				messages: [
					{ role: "developer", content: `${staticText}\n\n${dynamicText}` },
					{ role: "user", content: "hi" },
				],
			},
			dynamicText,
		)
		expect(splitCompletions?.messages).toEqual([
			{ role: "developer", content: staticText },
			{ role: "developer", content: dynamicText },
			{ role: "user", content: "hi" },
		])
	})
})
