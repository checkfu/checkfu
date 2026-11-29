import type { ModelPriceEvidence } from "@checkfu/pi-providers/runtime"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import type { ModelPricingSnapshot, ModelRequestCost } from "@checkfu/sdk/ModelUsageLedger"
import type { Api, Model, Usage } from "@earendil-works/pi-ai"

const validPrice = (value: number) => Number.isFinite(value) && value >= 0

const rate = (cost: Model<Api>["cost"]) => ({
	input: cost.input,
	output: cost.output,
	cache_read: cost.cacheRead,
	cache_write: cost.cacheWrite,
})

// Copy every rate before dispatch. Never retain a mutable catalog/model object
// or recalculate an old request using the catalog available when it is read.
export const snapshotRequestPricing = (
	model: Model<Api>,
	evidence: ModelPriceEvidence,
): ModelPricingSnapshot => {
	if (evidence.type === "unknown") {
		return evidence
	}

	const prices = {
		type: "catalog" as const,
		currency: "USD" as const,
		source: evidence.source,
		per_million_tokens: rate(model.cost),
		tiers: (model.cost.tiers ?? []).map((tier) => ({
			input_tokens_above: tier.inputTokensAbove,
			...rate(tier),
		})),
		image_output_per_million_tokens: model.cost.imageOutput ?? null,
		long_cache_write_input_multiplier: 2,
	}
	const values = [
		...Object.values(prices.per_million_tokens),
		...prices.tiers.flatMap(({ input_tokens_above: _, ...rates }) => Object.values(rates)),
		...(prices.image_output_per_million_tokens === null
			? []
			: [prices.image_output_per_million_tokens]),
	]
	if (
		prices.tiers.length > 32 ||
		prices.tiers.some(
			(tier) => !Number.isSafeInteger(tier.input_tokens_above) || tier.input_tokens_above < 0,
		) ||
		!values.every(validPrice) ||
		(!evidence.explicitlyFree && values.every((value) => value === 0))
	) {
		return { type: "unknown", reason: "price_unavailable" }
	}
	return prices
}

const microUsd = (value: number): number | null => {
	if (!Number.isFinite(value) || value < 0) {
		return null
	}
	const result = Math.ceil(value)
	return Number.isSafeInteger(result) && result >= 0 && result <= MAX_QUERY_INTEGER ? result : null
}

export const requestCost = (
	pricing: ModelPricingSnapshot,
	usage: Usage | null,
): ModelRequestCost => {
	const unknown = { type: "unknown", micro_usd: null } as const
	if (usage === null) {
		return unknown
	}
	if (usage.cost.totalFromProvider === true) {
		const amount = microUsd(usage.cost.total * 1_000_000)
		return amount === null ? unknown : { type: "provider_reported", micro_usd: amount }
	}
	if (pricing.type === "unknown") {
		return unknown
	}
	const counts = [
		usage.input,
		usage.output,
		usage.cacheRead,
		usage.cacheWrite,
		usage.cacheWrite1h ?? 0,
		usage.imageOutput ?? 0,
	]
	if (
		!counts.every((value) => Number.isSafeInteger(value) && value >= 0) ||
		(usage.cacheWrite1h ?? 0) > usage.cacheWrite ||
		(usage.imageOutput ?? 0) > usage.output
	) {
		return unknown
	}
	const input = usage.input + usage.cacheRead + usage.cacheWrite
	let rates = pricing.per_million_tokens
	let threshold = -1
	for (const tier of pricing.tiers) {
		if (input > tier.input_tokens_above && tier.input_tokens_above > threshold) {
			rates = tier
			threshold = tier.input_tokens_above
		}
	}
	const longWrite = usage.cacheWrite1h ?? 0
	const imageTokens =
		pricing.image_output_per_million_tokens === null ? 0 : (usage.imageOutput ?? usage.output)
	const amount = microUsd(
		rates.input * usage.input +
			rates.output * (usage.output - imageTokens) +
			(pricing.image_output_per_million_tokens ?? 0) * imageTokens +
			rates.cache_read * usage.cacheRead +
			rates.cache_write * (usage.cacheWrite - longWrite) +
			rates.input * pricing.long_cache_write_input_multiplier * longWrite,
	)
	return amount === null ? unknown : { type: "catalog_estimate", micro_usd: amount }
}
