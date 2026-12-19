import type { Api, Model, Usage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import {
	openRouterReplyCost,
	providerReportedCost,
	requestCost,
	snapshotRequestPricing,
} from "../src/Pi/PiRequestPricing.ts"
import * as Effect from "effect/Effect"
import { staticPiProviderRuntime } from "../src/Pi/Providers.ts"
import { MAX_QUERY_INTEGER } from "../src/Protocol/Limits.ts"
import type { RefreshedPriceTable } from "../src/Protocol/Pricing.ts"
import { PI_CATALOG_SOURCE } from "../src/Providers/CatalogIndex.ts"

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
