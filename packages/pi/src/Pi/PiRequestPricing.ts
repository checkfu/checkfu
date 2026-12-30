import * as BigDecimal from "effect/BigDecimal"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { ModelRequestCost } from "../Protocol/ProtocolSchemas.ts"
import type { ModelPriceEvidence } from "../Providers/Runtime.ts"
import { MAX_QUERY_INTEGER } from "../Protocol/Limits.ts"
import { OPERATOR_PRICE_SOURCE, withListedCachePrices } from "../Protocol/Pricing.ts"
import type { ModelPricingSnapshot } from "../Protocol/Pricing.ts"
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
/** Copies immutable per-million-token pricing rates and tiers for a model before request dispatch. */
export const snapshotRequestPricing = (
	model: Pick<Model<Api>, "cost">,
	evidence: ModelPriceEvidence,
): ModelPricingSnapshot => {
	if (evidence.type === "unknown") {
		return evidence
	}

	const refreshed = evidence.refreshed
	// An operator states all four rates, so a zero there is meant.
	const cost =
		evidence.source === OPERATOR_PRICE_SOURCE
			? model.cost
			: {
					...withListedCachePrices(model.cost),
					tiers: (model.cost.tiers ?? []).map(withListedCachePrices),
				}
	const prices = {
		type: "catalog" as const,
		currency: "USD" as const,
		source: evidence.source,
		per_million_tokens: refreshed === undefined ? rate(cost) : { ...refreshed },
		tiers:
			refreshed === undefined
				? (cost.tiers ?? []).map((tier) => ({
						input_tokens_above: tier.inputTokensAbove,
						...rate(tier),
					}))
				: [],
		image_output_per_million_tokens:
			refreshed === undefined ? (model.cost.imageOutput ?? null) : null,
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

const maxCost = BigDecimal.fromNumberUnsafe(MAX_QUERY_INTEGER)
const microPerDollar = BigDecimal.fromBigInt(1_000_000n)

const microUsd = (value: BigDecimal.BigDecimal): number | null => {
	const rounded = BigDecimal.ceil(value)
	return BigDecimal.isGreaterThan(rounded, maxCost) ? null : BigDecimal.toNumberUnsafe(rounded)
}

/** Sums token counts times their per-million dollar rates in decimal, then rounds up once to micro-USD. */
export const listedTokenCost = (factors: ReadonlyArray<ReadonlyArray<number>>): number | null => {
	if (!factors.every((term) => term.every(validPrice))) {
		return null
	}
	return microUsd(
		BigDecimal.sumAll(
			factors.map((term) => BigDecimal.multiplyAll(term.map(BigDecimal.fromNumberUnsafe))),
		),
	)
}

/** Sums provider-reported dollar charges before rounding to an integer micro-USD `ModelRequestCost`. */
export const providerReportedCost = (...charges: [number, ...Array<number>]): ModelRequestCost => {
	const amount = charges.every(validPrice)
		? microUsd(
				BigDecimal.multiply(
					BigDecimal.sumAll(charges.map(BigDecimal.fromNumberUnsafe)),
					microPerDollar,
				),
			)
		: null
	return amount === null
		? { type: "unknown", micro_usd: null }
		: { type: "provider_reported", micro_usd: amount }
}

const BilledUsd = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const OpenRouterAccounting = Schema.Struct({
	cost: BilledUsd,
	is_byok: Schema.Boolean,
	cost_details: Schema.optionalKey(Schema.Unknown),
})
const OpenRouterUpstreamCost = Schema.Struct({
	upstream_inference_cost: Schema.NullOr(BilledUsd),
	upstream_inference_prompt_cost: Schema.optionalKey(BilledUsd),
	upstream_inference_completions_cost: Schema.optionalKey(BilledUsd),
})
const decodeAccounting = Schema.decodeUnknownOption(OpenRouterAccounting)
const decodeUpstreamCost = Schema.decodeUnknownOption(OpenRouterUpstreamCost)
const UNKNOWN_COST: ModelRequestCost = { type: "unknown", micro_usd: null }

/**
 * What OpenRouter billed for a reply, plus the upstream charge when the caller's own key was used;
 * unknown unless the reply states both. Kept free of pi-ai so the API Worker can read it.
 */
export const openRouterReplyCost = (usage: unknown): ModelRequestCost => {
	const accounting = Option.getOrUndefined(decodeAccounting(usage))
	if (accounting === undefined) {
		return UNKNOWN_COST
	}
	if (!accounting.is_byok) {
		return providerReportedCost(accounting.cost)
	}
	const details = Option.getOrUndefined(decodeUpstreamCost(accounting.cost_details))
	if (details === undefined) {
		return UNKNOWN_COST
	}
	if (details.upstream_inference_cost !== null) {
		return providerReportedCost(accounting.cost, details.upstream_inference_cost)
	}
	const {
		upstream_inference_prompt_cost: prompt,
		upstream_inference_completions_cost: completion,
	} = details
	return prompt === undefined || completion === undefined
		? UNKNOWN_COST
		: providerReportedCost(accounting.cost, prompt, completion)
}

const ratesFor = (pricing: Extract<ModelPricingSnapshot, { type: "catalog" }>, input: number) => {
	let rates = pricing.per_million_tokens
	let threshold = -1
	for (const tier of pricing.tiers) {
		if (input > tier.input_tokens_above && tier.input_tokens_above > threshold) {
			rates = tier
			threshold = tier.input_tokens_above
		}
	}
	return rates
}

/** Calculates a request's settled cost in micro-USD from provider totals or a catalog pricing snapshot. */
export const requestCost = (
	pricing: ModelPricingSnapshot,
	usage: Usage | null,
): ModelRequestCost => {
	const unknown = { type: "unknown", micro_usd: null } as const
	if (usage === null) {
		return unknown
	}
	if (usage.cost.totalFromProvider === true) {
		return providerReportedCost(usage.cost.total)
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
	const rates = ratesFor(pricing, input)
	const longWrite = usage.cacheWrite1h ?? 0
	const imageTokens =
		pricing.image_output_per_million_tokens === null ? 0 : (usage.imageOutput ?? usage.output)
	const factors = [
		[rates.input, usage.input],
		[rates.output, usage.output - imageTokens],
		[pricing.image_output_per_million_tokens ?? 0, imageTokens],
		[rates.cache_read, usage.cacheRead],
		[rates.cache_write, usage.cacheWrite - longWrite],
		[rates.input, pricing.long_cache_write_input_multiplier, longWrite],
	]
	const amount = listedTokenCost(factors)
	return amount === null ? unknown : { type: "catalog_estimate", micro_usd: amount }
}

const wholeTokens = (value: number) => Math.max(0, Math.ceil(value))

/** Prices all estimated input at its dearest applicable rate plus the maximum output. */
export const possibleRequestCost = (
	pricing: ModelPricingSnapshot,
	inputTokens: number,
	maxOutputTokens: number,
	api: Api,
): number | undefined => {
	if (pricing.type === "unknown") {
		return undefined
	}
	const input = wholeTokens(inputTokens)
	const output = wholeTokens(maxOutputTokens)
	const rates = ratesFor(pricing, input)
	const read = rates.cache_read > rates.input
	const request: Usage = {
		input: read ? 0 : input,
		output,
		cacheRead: read ? input : 0,
		cacheWrite: 0,
		imageOutput: (pricing.image_output_per_million_tokens ?? 0) > rates.output ? output : 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	}
	// A list without a write price has the input price there, which an operator may also mean.
	const pricesWrites =
		rates.cache_write !== 0 &&
		(rates.cache_write !== rates.input || pricing.source === OPERATOR_PRICE_SOURCE)
	const shapes: Array<Usage> = [request]
	// These adapters report hour writes separately, even when ordinary writes are free.
	if (pricesWrites || api === "anthropic-messages" || api === "bedrock-converse-stream") {
		const write = { ...request, input: 0, cacheRead: 0, cacheWrite: input }
		shapes.push(write, { ...write, cacheWrite1h: input })
	}
	const costs = shapes.map((usage) => requestCost(pricing, usage).micro_usd)
	return costs.every((cost) => cost !== null) ? Math.max(...costs) : undefined
}
