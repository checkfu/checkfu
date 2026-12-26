import * as Schema from "effect/Schema"

const Price = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))
const TokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Rates = {
	input: Price,
	output: Price,
	cache_read: Price,
	cache_write: Price,
}

export const ModelPricingSnapshot = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("catalog"),
		currency: Schema.Literal("USD"),
		source: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(256)),
		per_million_tokens: Schema.Struct(Rates),
		tiers: Schema.Array(Schema.Struct({ input_tokens_above: TokenCount, ...Rates })).check(
			Schema.isMaxLength(32),
		),
		image_output_per_million_tokens: Schema.NullOr(Price),
		long_cache_write_input_multiplier: Price,
	}),
	Schema.Struct({
		type: Schema.Literal("unknown"),
		reason: Schema.Literals(["custom_provider", "unlisted_model", "price_unavailable"]),
	}),
])
export type ModelPricingSnapshot = typeof ModelPricingSnapshot.Type

/** The pricing source of a model whose price the operator set on its custom provider. */
export const OPERATOR_PRICE_SOURCE = "operator"

/** A list's rates. Many lists say zero for a cache price they do not have: those tokens count as input. */
export const withListedCachePrices = <
	Rates extends { readonly input: number; readonly cacheRead: number; readonly cacheWrite: number },
>(
	rates: Rates,
): Rates => ({
	...rates,
	cacheRead: rates.cacheRead === 0 ? rates.input : rates.cacheRead,
	cacheWrite: rates.cacheWrite === 0 ? rates.input : rates.cacheWrite,
})

/** Per-million-token USD rates of one model in a refreshed price table. */
export const RefreshedModelRates = Schema.Struct(Rates)
export type RefreshedModelRates = typeof RefreshedModelRates.Type

/**
 * Prices refreshed after a release, keyed by provider then model id. A request dispatched while a
 * table holds its model is priced from the table; the catalog prices every other request.
 */
export const RefreshedPriceTable = Schema.Struct({
	source: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(64)),
	refreshed_at: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(64)),
	prices: Schema.Record(Schema.String, Schema.Record(Schema.String, RefreshedModelRates)),
})
export type RefreshedPriceTable = typeof RefreshedPriceTable.Type

/** The rates a refreshed table gives a model, with the source a pricing snapshot records for them. */
export const refreshedRates = (
	table: RefreshedPriceTable | null | undefined,
	provider: string,
	model: string,
): { readonly source: string; readonly rates: RefreshedModelRates } | undefined => {
	const rates = table?.prices[provider]?.[model]
	return table === null || table === undefined || rates === undefined
		? undefined
		: { source: `${table.source}@${table.refreshed_at}`, rates }
}
