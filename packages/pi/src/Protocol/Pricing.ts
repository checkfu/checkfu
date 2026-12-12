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
