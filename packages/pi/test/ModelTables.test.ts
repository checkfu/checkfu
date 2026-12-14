import type { Api, Model } from "@earendil-works/pi-ai"
import { FIREWORKS_MODELS } from "@earendil-works/pi-ai/providers/fireworks.models"
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models"
import { GROQ_MODELS } from "@earendil-works/pi-ai/providers/groq.models"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { turnThinkingLevel } from "../src/Pi/PiDurableEngine.ts"
import { snapshotRequestPricing } from "../src/Pi/PiRequestPricing.ts"
import { staticPiProviderRuntime } from "../src/Pi/Providers.ts"
import { BEARER_KEY_ROUTE, deriveStoredProvider } from "../src/Providers/CatalogProviders.ts"
import { loadModelTables } from "../src/Providers/ModelTables.ts"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import { DEFAULT_SYNTHESIZED_CONTEXT_WINDOW } from "../src/Providers/Types.ts"

const firstOf = (table: Readonly<Record<string, Model<Api>>>, api: Api): Model<Api> => {
	const model = Object.values(table).find(
		(candidate) => candidate.api === api && candidate.reasoning && candidate.cost.input > 0,
	)
	if (model === undefined) {
		throw new Error(`The table lists no priced reasoning model on ${api}.`)
	}
	return model
}

const stored = (id: string, base_url: string) => {
	const spec = deriveStoredProvider(id, {
		base_url,
		format: "openai-completions",
		...BEARER_KEY_ROUTE,
	})?.spec
	if (spec === undefined) {
		throw new Error(`The stored provider "${id}" did not derive.`)
	}
	return spec
}

const operation = { currentOperationId: () => null }
const listedGroq = firstOf(GROQ_MODELS, "openai-completions")

it("leaves a provider's models without facts until its table has loaded", () => {
	const model = createProviderModels({ env: {} }).getModel("groq", listedGroq.id)
	expect(model).toMatchObject({
		reasoning: false,
		contextWindow: DEFAULT_SYNTHESIZED_CONTEXT_WINDOW,
		cost: { input: 0, output: 0 },
	})
	expect(turnThinkingLevel("high", model)).toBe("off")
})

it("prices a catalog provider's listed model and gives it the table's reasoning facts", async () => {
	const session = await Effect.runPromise(
		staticPiProviderRuntime({ env: {} }).forSession({ sessionId: "session" }),
	)
	const model = session.createModels(operation).getModel("groq", listedGroq.id)
	expect(model).toEqual({ ...listedGroq, provider: "groq" })
	if (model === undefined) {
		throw new Error("The listed model did not resolve.")
	}
	expect(turnThinkingLevel("high", model)).toBe("high")
	const priced = snapshotRequestPricing(model, session.pricingFor(model))
	expect(priced).toMatchObject({
		type: "catalog",
		per_million_tokens: { input: listedGroq.cost.input, output: listedGroq.cost.output },
	})

	const unknown = session.createModels(operation).getModel("groq", "a-model-no-table-lists")
	expect(unknown).toMatchObject({ reasoning: false, cost: { input: 0, output: 0 } })
	expect(unknown === undefined ? undefined : session.pricingFor(unknown)).toEqual({
		type: "unknown",
		reason: "unlisted_model",
	})
})

it("serves a listed model on the provider's own wire format without the table's request settings", async () => {
	const session = await Effect.runPromise(
		staticPiProviderRuntime({ env: {} }).forSession({ sessionId: "session" }),
	)
	const listed = firstOf(GOOGLE_MODELS, "google-generative-ai")
	const model = session.createModels(operation).getModel("google-gemini", listed.id)
	expect(model).toMatchObject({
		api: "openai-completions",
		provider: "google-gemini",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
		reasoning: true,
		input: listed.input,
		cost: listed.cost,
		contextWindow: listed.contextWindow,
		maxTokens: listed.maxTokens,
	})
	expect(model).not.toHaveProperty("compat")
	expect(Object.values(model?.thinkingLevelMap ?? {}).every((value) => value === null)).toBe(true)
	expect(model === undefined ? undefined : session.pricingFor(model)).toMatchObject({
		type: "catalog",
	})
})

it("prices a saved provider whose ID and host a table names, and no provider that only shares the ID", async () => {
	const session = await Effect.runPromise(
		staticPiProviderRuntime({ env: {} }).forSession({ sessionId: "session" }),
	)
	const listed = firstOf(FIREWORKS_MODELS, "openai-completions")
	const indexed = stored("fireworks-ai", "https://api.fireworks.ai/inference/v1")
	const before = { ...operation, storedProviders: [indexed] }
	expect(session.createModels(before).getModel("fireworks-ai", listed.id)?.reasoning).toBe(false)

	await loadModelTables(["fireworks-ai"])
	const model = session.createModels(before).getModel("fireworks-ai", listed.id)
	expect(model).toMatchObject({
		provider: "fireworks-ai",
		baseUrl: "https://api.fireworks.ai/inference/v1",
		reasoning: true,
		cost: listed.cost,
		contextWindow: listed.contextWindow,
	})
	if (model === undefined) {
		throw new Error("The listed model did not resolve.")
	}
	expect(session.pricingFor(model, before)).toMatchObject({ type: "catalog" })
	expect(session.pricingFor(model)).toEqual({ type: "unknown", reason: "unlisted_model" })

	const described = {
		...operation,
		storedProviders: [stored("fireworks-ai", "https://llm.described.example/v1")],
	}
	const other = session.createModels(described).getModel("fireworks-ai", listed.id)
	expect(other).toMatchObject({
		baseUrl: "https://llm.described.example/v1",
		reasoning: false,
		cost: { input: 0, output: 0 },
	})
	expect(other === undefined ? undefined : session.pricingFor(other, described)).toEqual({
		type: "unknown",
		reason: "unlisted_model",
	})
})
