import type { AssistantMessage, Context, Tool } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import type { ProviderSpec } from "../src/Providers/Types.ts"

const usage = {
	input: 12,
	output: 7,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 19,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const proxy: ProviderSpec = {
	id: "acme",
	name: "Acme",
	source: "custom",
	defaultFormat: "anthropic-messages",
	formats: ["anthropic-messages"],
	baseUrl: "https://llm.acme.example/v1",
	auth: { kind: "none" },
	allowUnlistedModels: true,
	modelDefaults: { reasoning: true },
}

const tool = (name: string): Tool => ({
	name,
	description: `Runs ${name}`,
	parameters: { type: "object", properties: {} },
})

type Turn = Context["messages"]

const run = async (
	provider: string,
	modelId: string,
	tools: ReadonlyArray<Tool>,
	turns: (reply: (thought: string, call?: string) => AssistantMessage) => Turn,
) => {
	const models = createProviderModels({
		env: {
			ANTHROPIC_API_KEY: "sk-ant-fixture",
			OPENROUTER_API_KEY: "sk-or-fixture",
			CLOUDFLARE_AI_API_KEY: "fixture",
			CLOUDFLARE_ACCOUNT_ID: "account",
			CLOUDFLARE_GATEWAY_ID: "gateway",
		},
		customProviders: [proxy],
	})
	const model = models.getModel(provider, modelId)
	if (model === undefined) {
		throw new Error(`${provider} has no ${modelId}.`)
	}
	const messages = turns((thought, call) => ({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: thought, thinkingSignature: `signed ${thought}` },
			call === undefined
				? { type: "text", text: "Done." }
				: { type: "toolCall", id: `call_${call}`, name: call, arguments: {} },
		],
		api: model.api,
		provider,
		model: model.id,
		usage,
		stopReason: call === undefined ? "stop" : "toolUse",
		timestamp: 2,
	}))
	const sent: Array<string> = []
	await models.completeSimple(
		model,
		{ systemPrompt: "You are a careful assistant.", messages, tools: [...tools] },
		{
			fetch: async (input, init) => {
				sent.push(await new Request(input, init).text())
				return Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 })
			},
			maxTokens: 2048,
			reasoning: "medium",
			maxRetries: 0,
		},
	)
	expect(sent).toHaveLength(1)
	const body = sent[0] ?? ""
	return {
		thoughts: ["first", "second", "third"].filter((thought) => body.includes(`signed ${thought}`)),
		calls: ["read", "search", "lookup"].filter((name) => body.includes(`call_${name}`)),
	}
}

const user = (text: string): Turn[number] => ({ role: "user", content: text, timestamp: 1 })
const result = (name: string): Turn[number] => ({
	role: "toolResult",
	toolCallId: `call_${name}`,
	toolName: name,
	content: [{ type: "text", text: "ok" }],
	isError: false,
	timestamp: 3,
})

const finished = (reply: (thought: string, call?: string) => AssistantMessage): Turn => [
	user("Read it."),
	reply("first", "read"),
	result("read"),
	reply("second"),
	user("Go on."),
]

const GATEWAY = ["cloudflare-ai-gateway", "claude-fable-5-2"] as const

describe("the thinking of finished turns", () => {
	it.each([
		["the tools are unchanged", [tool("read"), tool("lookup")]],
		["a used tool was removed", [tool("lookup")]],
	])("stays out of a request through the gateway when %s", async (_when, tools) => {
		expect(await run(...GATEWAY, tools, finished)).toEqual({ thoughts: [], calls: ["read"] })
	})

	it("stays out after a turn that loaded a tool, and the running turn keeps its own", async () => {
		const tools = [tool("search"), tool("lookup")]
		const loading = (reply: (thought: string, call?: string) => AssistantMessage): Turn => [
			user("Look it up."),
			reply("first", "search"),
			result("search"),
			reply("second", "lookup"),
			result("lookup"),
		]
		expect(await run(...GATEWAY, tools, loading)).toEqual({
			thoughts: ["first", "second"],
			calls: ["search", "lookup"],
		})
		expect(
			await run(...GATEWAY, tools, (reply) => [
				...loading(reply),
				reply("third"),
				user("And now?"),
			]),
		).toEqual({ thoughts: [], calls: ["search", "lookup"] })
	})

	it.each([
		["openrouter", "~anthropic/claude-sonnet-latest"],
		["acme", "claude-fable-5-2"],
	])("stays out of a request to %s %s", async (provider, modelId) => {
		expect(await run(provider, modelId, [tool("read")], finished)).toEqual({
			thoughts: [],
			calls: ["read"],
		})
	})

	it.each([
		["anthropic", "claude-fable-5-2"],
		["openrouter", "anthropic/claude-fable-5.2"],
		["openrouter", "anthropic/claude-opus-4.8"],
		["acme", "another-model"],
	])("is sent to %s %s", async (provider, modelId) => {
		expect(await run(provider, modelId, [tool("lookup")], finished)).toEqual({
			thoughts: ["first", "second"],
			calls: ["read"],
		})
	})
})
