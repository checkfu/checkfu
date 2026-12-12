import type { Api, Message, Model } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { PI_HARNESS_SETTINGS } from "../src/Pi/PiContextBudget.ts"
import {
	PROMPT_CACHE_RETENTION,
	hashPromptPrefix,
	injectDynamicSystemContext,
	serializeStablePromptPrefix,
	splitAnthropicSystemPayload,
} from "../src/Pi/PromptCache.ts"

const makeStaticHead = (instructions: string, timestamp: number): Message => ({
	role: "system",
	content: "",
	sections: {
		instructions: `<instructions>\n${instructions}\n</instructions>`,
		workspace: "<workspace>\nDurable /workspace environment.\n</workspace>",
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

		const run1Messages = injectDynamicSystemContext(
			run1Base,
			"Session ID: sess_A\nTimestamp: 2026-12-11T00:00:00Z\nMounts: /mnt/a",
			1_700_000_001_500,
		)
		const run2Messages = injectDynamicSystemContext(
			run2Base,
			"Session ID: sess_B\nTimestamp: 2026-12-12T12:34:56Z\nMounts: /mnt/b",
			1_700_099_999_500,
		)

		const prefix1 = serializeStablePromptPrefix(run1Messages.slice(0, 1))
		const prefix2 = serializeStablePromptPrefix(run2Messages.slice(0, 1))
		expect(prefix1).toBe(prefix2)
		expect(hashPromptPrefix(prefix1)).toBe(hashPromptPrefix(prefix2))

		// Dynamic context lands strictly after the static head and differs per run.
		expect(run1Messages[1]?.role).toBe("system")
		expect(run2Messages[1]?.role).toBe("system")
		expect(run1Messages[1]?.content).not.toBe(run2Messages[1]?.content)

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

	it("splits collapsed Anthropic system payloads so the static head retains its 1h cache_control breakpoint", () => {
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

		const staticText = "<instructions>\nStable agent head.\n</instructions>"
		const dynamicText = "Session mounts: /mnt/docs\nRun timestamp: 2026-12-12T00:00:00Z"
		const collapsedPayload = {
			model: anthropicModel.id,
			system: [
				{
					type: "text",
					text: `${staticText}\n\n${dynamicText}`,
					cache_control: { type: "ephemeral", ttl: "1h" },
				},
			],
			messages: [{ role: "user", content: "hi" }],
		}

		const split = splitAnthropicSystemPayload(anthropicModel, collapsedPayload, dynamicText)
		expect(split).toBeDefined()
		expect(split?.system).toEqual([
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
	})
})
