import type { Context } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"

const env = {
	OPENAI_API_KEY: "sk-fixture",
	ANTHROPIC_API_KEY: "sk-ant-fixture",
	OPENROUTER_API_KEY: "sk-or-fixture",
	CLOUDFLARE_AI_API_KEY: "fixture",
	CLOUDFLARE_ACCOUNT_ID: "account",
	CLOUDFLARE_GATEWAY_ID: "gateway",
}

const conversation: Context = {
	systemPrompt: "You are a careful assistant.",
	messages: [{ role: "user", content: [{ type: "text", text: "Hello." }], timestamp: 1 }],
}

/** Models that always reason: none of them accepts a request that turns reasoning off. */
const alwaysReasoning = [
	["openai", "gpt-5.5-pro"],
	["openai", "gpt-6.2-sol"],
	["openai", "gpt-6.3-astra"],
	["openrouter", "openai/gpt-5"],
	["openrouter", "openai/gpt-5.5-pro"],
	["openrouter", "openai/gpt-6.3-astra"],
	["cloudflare-ai-gateway", "gpt-5.5-pro"],
	["cloudflare-ai-gateway", "gpt-6.3-astra"],
	["cloudflare-ai-gateway", "gpt-5"],
	["cloudflare-ai-gateway", "o3"],
	["cloudflare-ai-gateway", "openai/o4-mini"],
	["openrouter", "openai/gpt-5-pro"],
	["openrouter", "openai/o3"],
] as const

/** Models that reason unless told not to. */
const optionalReasoning = [
	["openai", "gpt-5.1"],
	["openai", "gpt-5.3-codex"],
] as const

const send = async (provider: string, modelId: string, reasoning?: "low") => {
	const sent: Array<unknown> = []
	const models = createProviderModels({ env })
	const model = models.getModel(provider, modelId)
	if (model === undefined) {
		throw new Error(`${provider}/${modelId} is not in the catalog`)
	}
	await models.completeSimple(model, conversation, {
		fetch: async (input, init) => {
			sent.push(await new Request(input, init).json())
			return Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 })
		},
		maxTokens: 1024,
		...(reasoning === undefined ? {} : { reasoning }),
		maxRetries: 0,
	})
	expect(sent).toHaveLength(1)
	return { model, text: JSON.stringify(sent[0]), body: sent[0] }
}

describe("what a request sends when no reasoning effort is chosen", { timeout: 30_000 }, () => {
	it.each(alwaysReasoning)("%s %s asks for no effort at all", async (provider, modelId) => {
		const { model, text, body } = await send(provider, modelId)
		expect(model.reasoning).toBe(true)
		expect(model.thinkingLevelMap?.off).toBeNull()
		expect(text).not.toContain('"none"')
		expect(body).not.toHaveProperty("reasoning")
		expect(body).not.toHaveProperty("reasoning_effort")
	})

	it.each(optionalReasoning)("%s %s turns reasoning off", async (provider, modelId) => {
		const { body } = await send(provider, modelId)
		expect(body).toMatchObject({ reasoning: { effort: "none" } })
	})
})

it.each(["gpt-5", "gpt-5-mini", "gpt-5-nano", "o3", "o3-mini", "o4-mini", "openai/gpt-5"])(
	"keeps the effort of a session on %s, which left the gateway's list",
	async (modelId) => {
		const { model, body } = await send("cloudflare-ai-gateway", modelId, "low")
		expect(model.cost.input).toBeGreaterThan(0)
		expect(body).toMatchObject({
			model: modelId.replace("openai/", ""),
			reasoning: { effort: "low" },
		})
	},
)
