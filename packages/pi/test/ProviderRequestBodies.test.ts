import type { Context } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import type { SettleUsageInput } from "../src/Pi/ModelUsageCalls.ts"
import * as Effect from "effect/Effect"
import { possibleRequestCost, snapshotRequestPricing } from "../src/Pi/PiRequestPricing.ts"
import { staticPiProviderRuntime } from "../src/Pi/Providers.ts"
import { withStreamLoopGuard } from "../src/Pi/RunValidation.ts"
import { MODEL_RETRY_POLICY, retryTransientModelFailures } from "../src/Pi/PiModelRetry.ts"
import { recordModelRequests } from "../src/Pi/PiModelUsage.ts"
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
	{ provider: "anthropic", id: "claude-sonnet-5-5", sent: 32_000 },
	{ provider: "anthropic", id: "claude-sonnet-5-6", sent: 32_000 },
	{ provider: "anthropic", id: "claude-sonnet-5-6", explicit: 1024, sent: 1024 },
	{ provider: "anthropic", id: "claude-sonnet-5-6", explicit: 32_000, fallback: 4096, sent: 4096 },
	{ provider: "openrouter", id: "openai/gpt-6.2-sol", sent: 32_000 },
	{ provider: "openrouter", id: "openai/gpt-6.2-sol", sent: undefined, raw: true },
	{ provider: "openai", id: "gpt-6.2-sol", sent: 32_000 },
	{ provider: "openai", id: "gpt-6.2-sol", managed: "operation", deployment: false, sent: 32_000 },
	{ provider: "openai", id: "gpt-6.2-sol", managed: "operation", deployment: true, sent: 32_000 },
	{ provider: "openai", id: "gpt-6.2-sol", managed: "config", override: true, sent: 32_000 },
	{
		provider: "openai",
		id: "gpt-6.2-sol",
		managed: "operation",
		unsupported: true,
		sent: undefined,
	},
	{ provider: "openai", id: "gpt-6.2-sol", raw: true, sent: undefined },
	{ provider: "openai", id: "gpt-6.2-sol", explicit: 1, sent: 16 },
	{ provider: "openai", id: "gpt-6.2-sol", override: true, sent: undefined },
	{ provider: "openai", id: "gpt-6.2-sol", unsupported: true, explicit: 1024, sent: undefined },
	{ provider: "openai", id: "gpt-6.2-sol", signIn: true, sent: undefined },
])(
	"reserves the serialized output ceiling or the model maximum %o",
	async ({
		provider,
		id,
		sent,
		explicit,
		fallback,
		raw,
		unsupported,
		signIn,
		override,
		managed,
		deployment,
	}) => {
		const bodies: Array<unknown> = []
		const capture: typeof fetch = async (input, init) => {
			bodies.push(await new Request(input, init).json())
			return refused()
		}
		const managedProviderFetch = (id: string) => (id === "openai" ? capture : undefined)
		const configured = {
			...env,
			OPENAI_API_KEY:
				deployment === false ? undefined : signIn ? "fixture-sign-in" : env.OPENAI_API_KEY,
		}
		const runtime = staticPiProviderRuntime({
			env: configured,
			...(managed === "config" ? { managedProviderFetch } : {}),
		})
		const session = await Effect.runPromise(runtime.forSession({ sessionId: "sess_price" }))
		const registry = session.createModels(
			managed === "operation"
				? { currentOperationId: () => "op", managedProviderFetch }
				: undefined,
		)
		const original = registry.getModel(provider, id)
		if (!original) {
			throw new Error("Missing model")
		}
		const model = {
			...original,
			...(unsupported ? { compat: { ...original.compat, supportsMaxOutputTokens: false } } : {}),
		}
		const reserved: Array<number | undefined> = []
		const begins: Array<string> = []
		const settlements: Array<string> = []
		const recorded = recordModelRequests(
			withStreamLoopGuard(registry),
			"sess_price",
			() => 1,
			session.pricingFor,
			{
				begin: async (input) => {
					reserved.push(input.max_cost_micro_usd)
					begins.push(input.request_id)
					configured.OPENAI_API_KEY = "new-sign-in"
					return undefined
				},
				settle: async ({ request_id }) => {
					settlements.push(request_id)
					return undefined
				},
			},
			session,
		)
		const models = retryTransientModelFailures(
			recorded,
			"sess_price",
			{ ...MODEL_RETRY_POLICY, maxRetries: 0 },
			{
				current: (from) => (fallback === undefined ? from : { ...from, maxTokens: fallback }),
				after: () => undefined,
				moved: () => {},
			},
		)
		const options = {
			...(explicit === undefined ? {} : { maxTokens: explicit }),
			...(override ? { apiKey: "fixture-sign-in" } : {}),
			maxRetries: 0,
			fetch: managed
				? async () => {
						throw new Error("Bypassed managed transport")
					}
				: capture,
		}
		const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 1 }] }
		if (raw) {
			await models.complete(model, context, options)
		} else {
			await models.completeSimple(model, context, options)
		}
		expect(bodies).toHaveLength(1)
		const field =
			provider === "anthropic"
				? "max_tokens"
				: provider === "openrouter"
					? "max_completion_tokens"
					: "max_output_tokens"
		if (sent === undefined) {
			expect(bodies[0]).not.toHaveProperty(field)
		} else {
			expect(bodies[0]).toHaveProperty(field, sent)
		}
		const pricing = snapshotRequestPricing(model, session.pricingFor(model))
		const expected = possibleRequestCost(pricing, 3, sent ?? model.maxTokens, model.api)
		expect(expected).toBeDefined()
		expect(reserved).toEqual([expected])
		expect(settlements).toEqual(begins)
	},
)

const metered = (provider: ReturnType<typeof createProviderModels>) => {
	const settled: Array<SettleUsageInput> = []
	const models = recordModelRequests(
		provider,
		"sess_price",
		() => 1,
		() => ({ type: "catalog", source: "test", explicitlyFree: false }),
		{
			begin: async () => undefined,
			settle: async (input) => {
				settled.push(input)
				return undefined
			},
		},
	)
	return { models, settled }
}

it.each([
	{ cached: 4, expected: { input: 14, cacheRead: 4, cacheWrite: 2, output: 5, totalTokens: 25 } },
	{ cached: 21, expected: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 } },
])(
	"keeps valid token counts on a failed Responses event with $cached cached tokens",
	async ({ cached, expected }) => {
		const { models, settled } = metered(createProviderModels({ env }))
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
		expect(settled).toMatchObject([
			{
				usage_known: expected.totalTokens > 0,
				input_tokens: expected.input,
				output_tokens: expected.output,
				cache_read_input_tokens: expected.cacheRead,
				cache_creation_input_tokens: expected.cacheWrite,
			},
		])
	},
)

it.each([
	"missing",
	"reported",
	"mismatch",
	"unavailable",
	"byok",
	"custom",
	"managed",
	"negative",
	"invalid-id",
] as const)(
	"uses only a matching OpenRouter generation receipt when a price is absent (%s)",
	async (kind) => {
		const id = kind === "invalid-id" ? "gen-foo&secret" : "gen-test-987"
		const requests: Array<Request> = []
		const send: typeof fetch = async (input, init) => {
			const req = new Request(input, init)
			requests.push(req)
			if (req.method === "GET") {
				if (kind === "unavailable") {
					return new Response("", { status: 404 })
				}
				return Response.json({
					data: {
						id: kind === "mismatch" ? "gen-other" : id,
						is_byok: kind === "byok",
						total_cost: kind === "negative" ? -1 : 0.031,
					},
				})
			}
			const chunk = {
				id,
				model: "openai/gpt-5.5",
				object: "chat.completion.chunk",
				choices: [
					{ index: 0, delta: { role: "assistant", content: "Done" }, finish_reason: "stop" },
				],
				usage: {
					prompt_tokens: 12,
					completion_tokens: 4,
					total_tokens: 16,
					...(kind === "reported" ? { cost: 0.012, is_byok: false } : {}),
				},
			}
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			})
		}
		const { models, settled } = metered(
			createProviderModels({
				env,
				...(kind === "managed" ? { managedProviderFetch: () => send } : {}),
				...(kind === "custom"
					? { baseUrlOverrides: { openrouter: "http://127.0.0.1:9898/api/v1" } }
					: {}),
			}),
		)
		const model = models.getModel("openrouter", "openai/gpt-5.5")
		if (!model) {
			throw new Error("Missing model")
		}
		const message = await models.completeSimple(
			model,
			{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
			{ fetch: send, maxRetries: 0 },
		)
		const lookup = !["reported", "managed", "custom", "invalid-id"].includes(kind)
		expect(message.stopReason).toBe("stop")
		expect(requests.map((req) => req.method)).toEqual(lookup ? ["POST", "GET"] : ["POST"])
		if (lookup) {
			expect(requests[1]?.url).toBe("https://openrouter.ai/api/v1/generation?id=" + id)
			expect(requests[1]?.headers.get("authorization")).toBe("Bearer " + env.OPENROUTER_API_KEY)
			expect(requests[1]?.redirect).toBe("error")
		}
		if (kind === "reported" || kind === "missing") {
			expect(settled).toMatchObject([
				{ cost: { type: "provider_reported", micro_usd: kind === "reported" ? 12_000 : 31_000 } },
			])
			expect(message.usage.cost).toMatchObject({
				totalFromProvider: true,
				total: kind === "reported" ? 0.012 : 0.031,
			})
		} else {
			expect(settled).toHaveLength(1)
			expect(message.usage.cost.totalFromProvider).not.toBe(true)
		}
	},
)

it.each([
	{ cost: 0.000001, details: { upstream_inference_cost: 0.00002 }, expected: 21 },
	{
		cost: 0,
		details: {
			upstream_inference_cost: null,
			upstream_inference_prompt_cost: 0.000001,
			upstream_inference_completions_cost: 0.00002,
		},
		expected: 21,
	},
	{ cost: 0.0000002, details: { upstream_inference_cost: 0.00002 }, expected: 21 },
	{ cost: 0.000001, details: { upstream_inference_cost: null }, expected: null },
])(
	"settles OpenRouter streamed fees $cost plus upstream $details once",
	async ({ cost, details, expected }) => {
		const { models, settled } = metered(createProviderModels({ env }))
		const model = models.getModel("openrouter", "openai/gpt-5.5")
		if (!model) {
			throw new Error("Missing model")
		}
		let sent = 0
		const seen: Array<unknown> = []
		const chunk = {
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: "Done" }, finish_reason: "stop" }],
			usage: {
				prompt_tokens: 12,
				completion_tokens: 4,
				total_tokens: 16,
				cost,
				is_byok: true,
				cost_details: details,
			},
		}
		const message = await models.completeSimple(
			model,
			{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
			{
				fetch: async () => {
					sent++
					return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					})
				},
				onProviderStreamEvent: (event) => {
					seen.push(event)
				},
				maxRetries: 0,
			},
		)
		expect(sent).toBe(1)
		expect(seen).toEqual([chunk])
		expect(message.stopReason).toBe("stop")
		expect(settled).toHaveLength(1)
		if (expected === null) {
			expect(message.usage.cost.totalFromProvider).not.toBe(true)
			expect(settled[0]?.cost.type).not.toBe("provider_reported")
		} else {
			expect(settled[0]?.cost).toEqual({ type: "provider_reported", micro_usd: expected })
		}
	},
)

it("reads the OpenRouter upstream charge from an Anthropic message delta", async () => {
	const { models, settled } = metered(createProviderModels({ env }))
	const model = models.getModel("openrouter", "anthropic/claude-sonnet-5.5")
	if (!model) {
		throw new Error("Missing model")
	}
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg-test",
				type: "message",
				role: "assistant",
				model: model.id,
				content: [],
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: {
				output_tokens: 4,
				cost: 0.000001,
				is_byok: true,
				cost_details: { upstream_inference_cost: 0.00002 },
			},
		},
		{ type: "message_stop" },
	]
	const message = await models.completeSimple(
		model,
		{ messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
		{
			fetch: async () =>
				new Response(
					events
						.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
						.join(""),
					{ headers: { "content-type": "text/event-stream" } },
				),
			maxRetries: 0,
		},
	)
	expect(message.stopReason).toBe("stop")
	expect(settled).toMatchObject([{ cost: { type: "provider_reported", micro_usd: 21 } }])
})
