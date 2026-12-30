import type { Api, Model, Usage } from "@earendil-works/pi-ai"
import { PI_AI_VERSION } from "@earendil-works/pi-ai/utils/version"
import { describe, expect, it } from "vitest"
import {
	openRouterReplyCost,
	possibleRequestCost,
	providerReportedCost,
	requestCost,
	snapshotRequestPricing,
} from "../src/Pi/PiRequestPricing.ts"
import * as Effect from "effect/Effect"
import { staticPiProviderRuntime } from "../src/Pi/Providers.ts"
import { MAX_QUERY_INTEGER } from "../src/Protocol/Limits.ts"
import {
	parseCustomProviderCatalog,
	parseCustomProvidersManifest,
	serializeCustomProviderCatalog,
} from "../src/Providers/CustomProviders.ts"
import { synthesizeProviderModel } from "../src/Providers/ModelMaterialization.ts"
import { PI_CATALOG_SOURCE } from "../src/Providers/CatalogIndex.ts"
import { modelPriceEvidence } from "../src/Providers/Pricing.ts"
import type { RefreshedPriceTable } from "../src/Protocol/Pricing.ts"

const makeModel = (costOverrides: Partial<Model<Api>["cost"]> = {}): Model<Api> => ({
	id: "test-model",
	name: "Test Model",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: {
		input: 3,
		output: 15,
		cacheRead: 0.3,
		cacheWrite: 3.75,
		...costOverrides,
	},
	contextWindow: 200_000,
	maxTokens: 8192,
})

const makeUsage = (overrides: Partial<Usage> = {}): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	...overrides,
})

describe("PiRequestPricing usage accounting", () => {
	it("bounds a request's cost by its whole input at its dearest rate and its largest output", () => {
		const pricing = snapshotRequestPricing(makeModel(), {
			type: "catalog",
			source: "builtin_catalog",
			explicitlyFree: false,
		})
		// 1,000 input tokens written to the hour-long cache at twice $3/M, and 8,192 output tokens at $15/M.
		const bound = possibleRequestCost(pricing, 1000, 8192, "anthropic-messages")
		expect(bound).toBe(6000 + 122_880)
		expect(possibleRequestCost(pricing, 999.2, 0, "anthropic-messages")).toBe(6000)
		for (const usage of [
			{ input: 1000 },
			{ cacheRead: 1000 },
			{ cacheWrite: 1000 },
			{ cacheWrite: 1000, cacheWrite1h: 1000 },
			{ input: 200, cacheRead: 300, cacheWrite: 500, cacheWrite1h: 250 },
		]) {
			const settled = requestCost(pricing, makeUsage({ ...usage, output: 8192 })).micro_usd
			expect(settled).toBeLessThanOrEqual(bound ?? 0)
		}
		const freeWrites = snapshotRequestPricing(makeModel({ cacheWrite: 0 }), {
			type: "catalog",
			source: "builtin_catalog",
			explicitlyFree: false,
		})
		expect(possibleRequestCost(freeWrites, 1000, 8192, "openai-responses")).toBe(125_880)
		expect(
			possibleRequestCost(
				{ type: "unknown", reason: "price_unavailable" },
				1000,
				8192,
				"openai-responses",
			),
		).toBeUndefined()
	})

	it("reserves the cost of expensive cache reads at the active tier", () => {
		const pricing = snapshotRequestPricing(
			makeModel({
				input: 1,
				output: 3,
				cacheRead: 5,
				cacheWrite: 0,
				tiers: [
					{ inputTokensAbove: 2000, input: 2, output: 1, cacheRead: 0.5, cacheWrite: 9 },
					{ inputTokensAbove: 1000, input: 2, output: 1, cacheRead: 8, cacheWrite: 3 },
				],
			}),
			{ type: "catalog", source: "operator", explicitlyFree: false },
		)
		for (const [input, expected] of [
			[1000, 5300],
			[2000, 16_100],
			[3000, 27_100],
		] as const) {
			const bound = possibleRequestCost(pricing, input, 100, "anthropic-messages")
			expect(bound).toBe(expected)
			for (const usage of [
				{ input },
				{ cacheRead: input },
				{ cacheWrite: input },
				{ input: input / 2, cacheRead: input / 2 },
			]) {
				expect(
					requestCost(pricing, makeUsage({ ...usage, output: 100 })).micro_usd,
				).toBeLessThanOrEqual(expected)
			}
		}
	})

	it("allows for either text or image output at the selected tier", () => {
		const pricing = snapshotRequestPricing(
			makeModel({
				imageOutput: 20,
				tiers: [{ inputTokensAbove: 1000, input: 1, output: 30, cacheRead: 0.5, cacheWrite: 0 }],
			}),
			{ type: "catalog", source: "builtin_catalog", explicitlyFree: false },
		)
		expect(possibleRequestCost(pricing, 1000, 100, "openai-responses")).toBe(8000)
		expect(possibleRequestCost(pricing, 2000, 100, "openai-responses")).toBe(5000)
	})

	it("prices cached tokens as input where a list has no cache price, and keeps an operator's zero", () => {
		const cost = {
			input: 3,
			output: 15,
			cacheRead: 0,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 100_000, input: 6, output: 30, cacheRead: 0, cacheWrite: 0 }],
		}
		const priced = (source: string) =>
			snapshotRequestPricing({ cost }, { type: "catalog", source, explicitlyFree: false })
		const cached = (cacheRead: number) =>
			makeUsage({ input: 0, output: 0, cacheRead, cacheWrite: 1000 })
		const listed = priced("builtin_catalog")
		expect(requestCost(listed, cached(1000)).micro_usd).toBe(6000)
		expect(requestCost(listed, cached(200_000)).micro_usd).toBe(1_206_000)
		expect(possibleRequestCost(listed, 1000, 0, "openai-responses")).toBe(3000)
		expect(possibleRequestCost(listed, 1000, 0, "anthropic-messages")).toBe(6000)
		expect(possibleRequestCost(listed, 1000, 0, "bedrock-converse-stream")).toBe(6000)
		expect(requestCost(priced("operator"), cached(1000)).micro_usd).toBe(0)
		const equal = snapshotRequestPricing(
			{ cost: { ...cost, cacheWrite: 3, tiers: [] } },
			{ type: "catalog", source: "operator", explicitlyFree: false },
		)
		expect(possibleRequestCost(equal, 1000, 0, "anthropic-messages")).toBe(6000)
	})

	it("snapshots catalog pricing immutably and rejects unpriced or invalid rate tables", () => {
		const model = makeModel()
		const snapshot = snapshotRequestPricing(model, {
			type: "catalog",
			source: "builtin_catalog",
			explicitlyFree: false,
		})
		expect(snapshot).toMatchObject({
			type: "catalog",
			currency: "USD",
			source: "builtin_catalog",
			per_million_tokens: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
			long_cache_write_input_multiplier: 2,
		})

		// Mutating the live model object after snapshotting must not alter captured prices.
		model.cost.input = 999
		expect(snapshot.type === "catalog" && snapshot.per_million_tokens.input).toBe(3)

		expect(
			snapshotRequestPricing(makeModel({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), {
				type: "catalog",
				source: "builtin_catalog",
				explicitlyFree: false,
			}),
		).toEqual({ type: "unknown", reason: "price_unavailable" })

		expect(
			snapshotRequestPricing(makeModel({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), {
				type: "catalog",
				source: "builtin_catalog",
				explicitlyFree: true,
			}),
		).toMatchObject({ type: "catalog" })

		expect(
			snapshotRequestPricing(makeModel({ input: -1 }), {
				type: "catalog",
				source: "builtin_catalog",
				explicitlyFree: false,
			}),
		).toEqual({ type: "unknown", reason: "price_unavailable" })

		expect(
			snapshotRequestPricing(makeModel({ output: Number.NaN }), {
				type: "catalog",
				source: "builtin_catalog",
				explicitlyFree: false,
			}),
		).toEqual({ type: "unknown", reason: "price_unavailable" })

		const tooManyTiers = Array.from({ length: 33 }, (_, i) => ({
			inputTokensAbove: (i + 1) * 10_000,
			input: 5,
			output: 20,
			cacheRead: 0.5,
			cacheWrite: 6,
		}))
		expect(
			snapshotRequestPricing(makeModel({ tiers: tooManyTiers }), {
				type: "catalog",
				source: "builtin_catalog",
				explicitlyFree: false,
			}),
		).toEqual({ type: "unknown", reason: "price_unavailable" })
	})

	it("calculates tiered, long-cache-write, image-output, and provider-reported costs in micro-USD", () => {
		const pricing = snapshotRequestPricing(
			makeModel({
				imageOutput: 40,
				tiers: [
					{ inputTokensAbove: 100_000, input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 },
					{ inputTokensAbove: 200_000, input: 10, output: 50, cacheRead: 1, cacheWrite: 12 },
				],
			}),
			{ type: "catalog", source: "builtin_catalog", explicitlyFree: false },
		)

		// Base tier: 1000 input ($3/M = 3000 micro-USD), 500 text out + 500 image out (7500 + 20000),
		// 1000 cacheRead (300), 600 short cacheWrite (2250), 400 1h cacheWrite @ 2x input (2400) = 35450.
		expect(
			requestCost(
				pricing,
				makeUsage({
					input: 1000,
					output: 1000,
					imageOutput: 500,
					cacheRead: 1000,
					cacheWrite: 1000,
					cacheWrite1h: 400,
				}),
			),
		).toEqual({ type: "catalog_estimate", micro_usd: 35_450 })

		// Highest matching tier (> 200_000 total input tokens including cache read/write).
		expect(
			requestCost(
				pricing,
				makeUsage({
					input: 150_000,
					cacheRead: 60_000,
					output: 1000,
					imageOutput: 0,
				}),
			),
		).toEqual({
			type: "catalog_estimate",
			micro_usd: 150_000 * 10 + 60_000 * 1 + 1000 * 50,
		})

		// Provider-reported total takes precedence even when catalog pricing is unknown.
		expect(
			requestCost(
				{ type: "unknown", reason: "unlisted_model" },
				makeUsage({
					cost: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						total: 1234.1 / 1_000_000,
						totalFromProvider: true,
					},
				}),
			),
		).toEqual({ type: "provider_reported", micro_usd: 1235 })
	})

	it("returns unknown cost on inconsistent token counts, negative values, or integer overflow", () => {
		const pricing = snapshotRequestPricing(makeModel(), {
			type: "catalog",
			source: "builtin_catalog",
			explicitlyFree: false,
		})

		expect(requestCost(pricing, null)).toEqual({ type: "unknown", micro_usd: null })
		expect(requestCost(pricing, makeUsage({ input: -1 }))).toEqual({
			type: "unknown",
			micro_usd: null,
		})
		expect(requestCost(pricing, makeUsage({ cacheWrite: 10, cacheWrite1h: 11 }))).toEqual({
			type: "unknown",
			micro_usd: null,
		})
		expect(requestCost(pricing, makeUsage({ output: 10, imageOutput: 11 }))).toEqual({
			type: "unknown",
			micro_usd: null,
		})
		expect(providerReportedCost(-0.5)).toEqual({ type: "unknown", micro_usd: null })
		expect(providerReportedCost(MAX_QUERY_INTEGER)).toEqual({ type: "unknown", micro_usd: null })
	})

	it.each([
		{ cost: 0.000001, cost_details: { upstream_inference_cost: 0.00002 }, expected: 21 },
		{
			cost: 0,
			cost_details: {
				upstream_inference_cost: null,
				upstream_inference_prompt_cost: 0.000001,
				upstream_inference_completions_cost: 0.00002,
			},
			expected: 21,
		},
		{
			cost: 0.0000002,
			cost_details: {
				upstream_inference_cost: null,
				upstream_inference_prompt_cost: 0.0000003,
				upstream_inference_completions_cost: 0.0000006,
			},
			expected: 2,
		},
	])(
		"rounds the OpenRouter fee $cost and upstream $cost_details once",
		({ cost, cost_details, expected }) => {
			expect(openRouterReplyCost({ cost, is_byok: true, cost_details })).toEqual({
				type: "provider_reported",
				micro_usd: expected,
			})
		},
	)

	it("reads what OpenRouter billed for a reply, counting the upstream key's cost when it used one", () => {
		expect(openRouterReplyCost({ cost: 1.23e-5, is_byok: false })).toEqual({
			type: "provider_reported",
			micro_usd: 13,
		})
		expect(
			openRouterReplyCost({
				cost: 0.000001,
				is_byok: true,
				cost_details: {
					upstream_inference_cost: 0.002,
					upstream_inference_prompt_cost: 0.0015,
					upstream_inference_completions_cost: 0.0005,
				},
			}),
		).toEqual({ type: "provider_reported", micro_usd: 2001 })
		expect(
			openRouterReplyCost({
				cost: 0.000001,
				is_byok: true,
				cost_details: {
					upstream_inference_cost: null,
					upstream_inference_prompt_cost: 0.0015,
					upstream_inference_completions_cost: 0.0005,
				},
			}),
		).toEqual({ type: "provider_reported", micro_usd: 2001 })
		expect(
			openRouterReplyCost({
				cost: 0.000001,
				is_byok: true,
				cost_details: { upstream_inference_cost: null, upstream_inference_prompt_cost: 0.0015 },
			}),
		).toEqual({ type: "unknown", micro_usd: null })
		expect(openRouterReplyCost({ cost: -1, is_byok: false })).toEqual({
			type: "unknown",
			micro_usd: null,
		})
		expect(openRouterReplyCost({ cost: 0.001, is_byok: true })).toEqual({
			type: "unknown",
			micro_usd: null,
		})
		expect(openRouterReplyCost({ cost: 0.001 })).toEqual({ type: "unknown", micro_usd: null })
		expect(openRouterReplyCost({ prompt_tokens: 10, completion_tokens: 4 })).toEqual({
			type: "unknown",
			micro_usd: null,
		})
		expect(openRouterReplyCost(undefined)).toEqual({ type: "unknown", micro_usd: null })
	})
})

describe("refreshed prices", () => {
	it("prices the next request from a refreshed table and leaves an earlier snapshot as it was", async () => {
		let table: RefreshedPriceTable | null = null
		const runtime = staticPiProviderRuntime(
			{ env: {} },
			Effect.sync(() => table),
		)
		const model = { ...makeModel(), id: "gpt-4o-mini", provider: "openai" }
		const usage = makeUsage({ input: 1_000_000, output: 1_000_000 })

		const before = await Effect.runPromise(runtime.forSession({ sessionId: "s" }))
		const first = snapshotRequestPricing(model, before.pricingFor(model))
		expect(first).toMatchObject({ type: "catalog", source: PI_CATALOG_SOURCE })
		const firstJson = JSON.stringify(first)
		const firstCost = requestCost(first, usage)

		table = {
			source: "openrouter",
			refreshed_at: "2026-12-19T00:00:00.000Z",
			prices: {
				openai: { "gpt-4o-mini": { input: 5, output: 11, cache_read: 1, cache_write: 2 } },
			},
		}
		const after = await Effect.runPromise(runtime.forSession({ sessionId: "s" }))
		const second = snapshotRequestPricing(model, after.pricingFor(model))
		expect(second).toEqual({
			type: "catalog",
			currency: "USD",
			source: "openrouter@2026-12-19T00:00:00.000Z",
			per_million_tokens: { input: 5, output: 11, cache_read: 1, cache_write: 2 },
			tiers: [],
			image_output_per_million_tokens: null,
			long_cache_write_input_multiplier: 2,
		})
		expect(requestCost(second, usage)).toEqual({ type: "catalog_estimate", micro_usd: 16_000_000 })
		expect(JSON.stringify(first)).toBe(firstJson)
		expect(requestCost(first, usage)).toEqual(firstCost)
		expect(firstCost).not.toEqual(requestCost(second, usage))

		const other = { ...model, id: "gpt-4o" }
		expect(snapshotRequestPricing(other, after.pricingFor(other))).toMatchObject({
			source: PI_CATALOG_SOURCE,
		})
	})
})

describe("the newest Anthropic models", () => {
	it.each([
		["claude-opus-5-6", { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }],
		["claude-sonnet-5-6", { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 }],
	])("runs %s at the library's price, never as free", async (id, per_million_tokens) => {
		const runtime = staticPiProviderRuntime({ env: { ANTHROPIC_API_KEY: "sk-ant-fixture" } })
		const session = await Effect.runPromise(runtime.forSession({ sessionId: "s" }))
		const model = session.createModels().getModel("anthropic", id)
		if (model === undefined) {
			throw new Error(`${id} is not in the catalog`)
		}
		expect(snapshotRequestPricing(model, session.pricingFor(model))).toMatchObject({
			type: "catalog",
			source: PI_CATALOG_SOURCE,
			per_million_tokens,
		})
	})

	it("names the installed library's version, so the saved catalog moves with it", () => {
		expect(PI_CATALOG_SOURCE, "Run `bun run catalog` in packages/pi.").toBe(
			`@earendil-works/pi-ai@${PI_AI_VERSION}`,
		)
	})

	it("keeps the catalog's price for a model it prices by tier", async () => {
		const tiered = "google/gemini-2.5-pro-preview"
		const open = (table: RefreshedPriceTable | null) =>
			Effect.runPromise(
				staticPiProviderRuntime({ env: {} }, Effect.succeed(table)).forSession({ sessionId: "s" }),
			)
		const catalog = await open(null)
		const models = catalog.createModels({ currentOperationId: () => null })
		const model = models.getModel("openrouter", tiered)
		const tier = model?.cost.tiers?.[0]
		if (model === undefined || tier === undefined) {
			throw new Error("Expected a catalog model with price tiers.")
		}
		const priced = snapshotRequestPricing(model, catalog.pricingFor(model))
		expect(priced).toMatchObject({ type: "catalog", source: PI_CATALOG_SOURCE })

		const refreshed = await open({
			source: "openrouter",
			refreshed_at: "2026-12-19T00:00:00.000Z",
			prices: { openrouter: { [tiered]: { input: 1, output: 2, cache_read: 0, cache_write: 0 } } },
		})
		const after = snapshotRequestPricing(model, refreshed.pricingFor(model))
		expect(after).toEqual(priced)
		// A request above the tier's input size costs the tier's rates, not the table's.
		const input = tier.inputTokensAbove + 1_000_000
		expect(requestCost(after, makeUsage({ input, output: 1_000_000 }))).toEqual({
			type: "catalog_estimate",
			micro_usd: Math.round(input * tier.input + 1_000_000 * tier.output),
		})
	})
})

describe("an operator's price for a custom provider's model", () => {
	const manifest = (price?: unknown, format = "openai-responses") =>
		JSON.stringify({
			gateway: {
				name: "Gateway",
				format,
				base_url: "https://gateway.example/v1",
				api_key_env: "CHECKFU_PROVIDER_SECRET_GATEWAY_API_KEY",
				models: {
					"house-1": price === undefined ? {} : { price },
					"house-2": {},
				},
			},
		})
	const price = { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 }
	const config = (customProviders: ReturnType<typeof parseCustomProvidersManifest>) => ({
		env: { CHECKFU_PROVIDER_SECRET_GATEWAY_API_KEY: "k" },
		customProviders,
	})

	it.each([
		{ format: "anthropic-messages", cache_write: 0, reserved: 17_184 },
		{ format: "anthropic-messages", cache_write: 2, reserved: 17_184 },
		{ format: "anthropic-messages", cache_write: 2.5, reserved: 17_184 },
		{ format: "anthropic-messages", cache_write: 5, reserved: 21_280 },
		{ format: "openai-responses", cache_write: 0, reserved: 8992 },
		{ format: "openai-completions", cache_write: 0, reserved: 8992 },
	])(
		"reserves $format with an ordinary write rate of $cache_write",
		({ format, cache_write, reserved }) => {
			const providers = parseCustomProvidersManifest(manifest({ ...price, cache_write }, format))
			const [spec] = providers
			const model = spec && synthesizeProviderModel(spec, "house-1", config(providers))
			if (!model) {
				throw new Error("Expected a model")
			}
			expect(model.api).toBe(format)
			const pricing = snapshotRequestPricing(model, modelPriceEvidence(config(providers), model))
			const cost = (cacheWrite1h: number) =>
				requestCost(pricing, makeUsage({ cacheWrite: 4096, cacheWrite1h, output: 100 })).micro_usd
			expect(cost(0)).toBe(4096 * cache_write + 800)
			if (format === "anthropic-messages") {
				expect(cost(4096)).toBe(17_184)
			}
			expect(possibleRequestCost(pricing, 4096, 100, model.api)).toBe(reserved)
		},
	)

	it("prices the model's requests as a catalog estimate from the operator, and leaves an unpriced one unknown", () => {
		const custom = parseCustomProvidersManifest(manifest(price))
		const [spec] = custom
		if (spec === undefined) {
			throw new Error("Expected a provider")
		}
		const priced = synthesizeProviderModel(spec, "house-1", config(custom))
		if (priced === undefined) {
			throw new Error("Expected a model")
		}
		const evidence = modelPriceEvidence(config(custom), priced)
		expect(evidence).toEqual({ type: "catalog", source: "operator", explicitlyFree: false })
		const pricing = snapshotRequestPricing(priced, evidence)
		expect(pricing).toMatchObject({
			type: "catalog",
			source: "operator",
			per_million_tokens: { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 },
		})
		expect(
			requestCost(
				pricing,
				makeUsage({ input: 1_000_000, output: 500_000, totalTokens: 1_500_000 }),
			),
		).toEqual({ type: "catalog_estimate", micro_usd: 6_000_000 })

		expect(modelPriceEvidence(config(custom), { provider: "gateway", id: "house-2" })).toEqual({
			type: "unknown",
			reason: "custom_provider",
		})
		const plain = parseCustomProvidersManifest(manifest())
		expect(modelPriceEvidence(config(plain), { provider: "gateway", id: "house-1" })).toEqual({
			type: "unknown",
			reason: "custom_provider",
		})
	})

	it("carries the price to the API's catalog, and refuses a price that is not four rates", () => {
		const catalog = parseCustomProviderCatalog(
			serializeCustomProviderCatalog(parseCustomProvidersManifest(manifest(price))),
		)
		expect(modelPriceEvidence(config(catalog), { provider: "gateway", id: "house-1" })).toEqual({
			type: "catalog",
			source: "operator",
			explicitlyFree: false,
		})
		for (const wrong of [
			{ input: 2, output: 8 },
			{ ...price, input: -1 },
			{ ...price, extra: 1 },
			"2",
		]) {
			expect(() => parseCustomProvidersManifest(manifest(wrong))).toThrow(/"price"/u)
		}
	})
})
