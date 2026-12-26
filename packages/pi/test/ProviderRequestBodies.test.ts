import type { Context } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import { BUILTIN_PROVIDERS } from "../src/Providers/Providers.ts"

const usage = {
	input: 12,
	output: 7,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 19,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const conversation = (api: string, provider: string, model: string): Context => ({
	systemPrompt: "You are a careful assistant.",
	messages: [
		{ role: "user", content: [{ type: "text", text: "What is in notes.txt?" }], timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "I will read it." },
				{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "notes.txt" } },
			],
			api,
			provider,
			model,
			usage,
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "Buy milk." }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: [{ type: "text", text: "Thanks. Summarize it." }], timestamp: 4 },
	],
	tools: [
		{
			name: "read",
			description: "Read a file",
			parameters: {
				type: "object",
				properties: { path: { type: "string" } },
				required: ["path"],
			},
		},
	],
})

const refused = () =>
	Promise.resolve(Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 }))

const env = {
	OPENAI_API_KEY: "sk-fixture",
	ANTHROPIC_API_KEY: "sk-ant-fixture",
	OPENROUTER_API_KEY: "sk-or-fixture",
	CLOUDFLARE_AI_API_KEY: "fixture",
	CLOUDFLARE_ACCOUNT_ID: "account",
	CLOUDFLARE_GATEWAY_ID: "gateway",
}

const cases = [
	["openai", "gpt-6.2-sol", "openai-responses"],
	["anthropic", "claude-sonnet-5-5", "anthropic-messages"],
	["openrouter", "anthropic/claude-sonnet-5.5", "anthropic-messages"],
	["openrouter", "openai/gpt-6.2-sol", "openai-completions"],
	["cloudflare-ai-gateway", "claude-sonnet-5-5", "anthropic-messages"],
	["cloudflare-ai-gateway", "gpt-6.2-sol", "openai-responses"],
	["cloudflare-ai-gateway", "deepseek/deepseek-chat", "openai-completions"],
	["cloudflare-workers-ai", "@cf/deepseek-ai/deepseek-v4.1-flash-1017", "openai-completions"],
] as const

describe("what each built-in provider sends", () => {
	it.each([
		["openai", "gpt-5.5", "max_output_tokens"],
		["openrouter", "openai/gpt-5.5", "max_completion_tokens"],
		["anthropic", "claude-sonnet-5-5", "max_tokens"],
		["anthropic", "claude-haiku-4-5", "max_tokens"],
	] as const)(
		"%s %s is asked for no more output than the window has room",
		async (id, modelId, field) => {
			const sent: Array<unknown> = []
			const models = createProviderModels({ env })
			const model = models.getModel(id, modelId)
			expect(model).toBeDefined()
			if (model === undefined) {
				return
			}
			const roomLeft = 20_000
			await models.completeSimple(
				model,
				{
					messages: [
						{ role: "user", content: "word".repeat(model.contextWindow - roomLeft), timestamp: 1 },
					],
				},
				{
					fetch: async (input, init) => {
						sent.push(await new Request(input, init).json())
						return refused()
					},
					maxTokens: 32_000,
					reasoning: "high",
					maxRetries: 0,
				},
			)
			expect(sent).toEqual([
				expect.objectContaining({
					[field]: expect.toSatisfy((limit: number) => limit > 0 && limit <= roomLeft),
				}),
			])
		},
	)

	it("covers every built-in provider's default API style", () => {
		for (const spec of BUILTIN_PROVIDERS) {
			expect(
				cases.some(([id, , format]) => id === spec.id && format === spec.defaultFormat),
				spec.id,
			).toBe(true)
		}
	})

	it.each(cases)("%s %s over %s", async (id, modelId, format) => {
		const sent: Array<{ readonly url: string; readonly body: unknown }> = []
		const transport: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			sent.push({ url: request.url, body: await request.json() })
			return refused()
		}
		const models = createProviderModels({ env })
		const model = models.getModel(id, modelId)
		expect(model?.api).toBe(format)
		if (model === undefined) {
			return
		}
		const reply = await models.completeSimple(model, conversation(format, id, model.id), {
			fetch: transport,
			maxTokens: 1024,
			reasoning: "medium",
			sessionId: "session-1",
			maxRetries: 0,
		})
		expect(reply.errorMessage).toContain("Fixture rate limit")
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchSnapshot()
	})
})

it.each([
	{ cached: 4, expected: { input: 14, cacheRead: 4, cacheWrite: 2, output: 5, totalTokens: 25 } },
	{ cached: 21, expected: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } },
])(
	"keeps valid token counts on a failed Responses event with $cached cached tokens",
	async ({ cached, expected }) => {
		const models = createProviderModels({ env })
		const model = models.getModel("openai", "gpt-5.5")
		if (!model) {
			throw new Error("Missing model")
		}
		const data = {
			type: "response.failed",
			response: {
				status: "failed",
				error: { code: "server_error", message: "interrupted generation" },
				usage: {
					input_tokens: 20,
					output_tokens: 5,
					total_tokens: 25,
					input_tokens_details: { cached_tokens: cached, cache_write_tokens: 2 },
				},
			},
		}
		const message = await models.completeSimple(
			model,
			{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
			{
				fetch: async () =>
					new Response(`event: response.failed\ndata: ${JSON.stringify(data)}\n\n`, {
						headers: { "content-type": "text/event-stream" },
					}),
				maxRetries: 0,
			},
		)
		expect(message.stopReason).toBe("error")
		expect(message.errorMessage).toContain("interrupted generation")
		expect(message.usage).toMatchObject(expected)
	},
)
