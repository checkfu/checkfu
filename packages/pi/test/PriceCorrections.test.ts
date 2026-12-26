import type { Api, Model } from "@earendil-works/pi-ai"
import { CLOUDFLARE_AI_GATEWAY_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway.models"
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { requestCost, snapshotRequestPricing } from "../src/Pi/PiRequestPricing.ts"
import { staticPiProviderRuntime } from "../src/Pi/Providers.ts"
import { PRICE_CORRECTIONS } from "../src/Providers/PriceCorrections.ts"

const LISTS = new Map<string, Readonly<Record<string, Model<Api>>>>([
	["openai", OPENAI_MODELS],
	["cloudflare-ai-gateway", CLOUDFLARE_AI_GATEWAY_MODELS],
])

/** The wrong prices the library lists, which the corrections replace. */
const LISTED_WRONGLY = new Map<string, Model<Api>["cost"]>([
	[
		"gpt-5.6-sol",
		{
			input: 4,
			output: 20,
			cacheRead: 0.4,
			cacheWrite: 5,
			tiers: [{ inputTokensAbove: 272_000, input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 }],
		},
	],
])

const usage = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
	input,
	output,
	cacheRead,
	cacheWrite,
	totalTokens: input + output + cacheRead + cacheWrite,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

describe("corrected prices", () => {
	it("are needed only while the library lists the wrong price", () => {
		for (const id of PRICE_CORRECTIONS.keys()) {
			for (const [provider, models] of LISTS) {
				expect(
					models[id]?.cost,
					`The library changed the price of ${provider}/${id}. Compare it with the published price, remove the correction in PriceCorrections.ts if it is right, and run \`bun run catalog\` in packages/pi.`,
				).toEqual(LISTED_WRONGLY.get(id))
			}
		}
	})

	it.each([
		["openai", "gpt-5.6-sol"],
		["cloudflare-ai-gateway", "gpt-5.6-sol"],
		["cloudflare-ai-gateway", "openai/gpt-5.6-sol"],
	])(
		"price a request to %s %s at the published rates, also above 272,000 input tokens",
		async (provider, id) => {
			const runtime = staticPiProviderRuntime({
				env: {
					OPENAI_API_KEY: "sk-fixture",
					CLOUDFLARE_AI_API_KEY: "fixture",
					CLOUDFLARE_ACCOUNT_ID: "account",
					CLOUDFLARE_GATEWAY_ID: "gateway",
				},
			})
			const session = await Effect.runPromise(runtime.forSession({ sessionId: "s" }))
			const model = session.createModels().getModel(provider, id)
			if (model === undefined) {
				throw new Error(`${provider} does not offer ${id}`)
			}
			const pricing = snapshotRequestPricing(model, session.pricingFor(model))
			expect(pricing).toMatchObject({
				type: "catalog",
				source: "developers.openai.com/api/docs/pricing@2026-12-26",
			})
			// 100,000 at $5, 100,000 at $0.50, 72,000 at $6.25 and 10,000 at $30 a million.
			expect(requestCost(pricing, usage(100_000, 100_000, 72_000, 10_000))).toEqual({
				type: "catalog_estimate",
				micro_usd: 1_300_000,
			})
			// One token more: 100,001 at $10, 100,000 at $1, 72,000 at $12.50 and 10,000 at $45 a million.
			expect(requestCost(pricing, usage(100_001, 100_000, 72_000, 10_000))).toEqual({
				type: "catalog_estimate",
				micro_usd: 2_450_010,
			})
		},
	)
})
