import * as Schema from "effect/Schema"
import {
	MicroUsd,
	ModelUsage,
	ModelRequestCost,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
	SessionId,
} from "./Schemas.ts"
export { MicroUsd, ModelRequestCost } from "./Schemas.ts"

const Price = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))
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
		source: NonEmptyString.check(Schema.isMaxLength(256)),
		per_million_tokens: Schema.Struct(Rates),
		tiers: Schema.Array(Schema.Struct({ input_tokens_above: NonNegativeInt, ...Rates })).check(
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

const RecordedUsage = ModelUsage.annotate({
	description:
		"input_tokens counts every input token; cache_read_input_tokens and cache_creation_input_tokens say how many of them the provider read from or wrote to its cache. Both are 0 for requests recorded before these counts were kept.",
})

export const ModelRequestUsage = Schema.Struct({
	type: Schema.Literal("model_request_usage"),
	id: NonEmptyString,
	session_id: SessionId,
	sequence: PositiveInt,
	turn: PositiveInt,
	provider: NonEmptyString,
	model: NonEmptyString,
	status: Schema.Literals(["pending", "settled"]),
	started_at: Schema.DateTimeUtc,
	settled_at: Schema.NullOr(Schema.DateTimeUtc),
	pricing: ModelPricingSnapshot,
	usage: Schema.NullOr(RecordedUsage).annotate({
		description:
			"null while the request is pending and when its token counts are unknown. Every count is 0 for a request that was not sent, or that the provider refused without a charge.",
	}),
	cost: ModelRequestCost,
})
export type ModelRequestUsage = typeof ModelRequestUsage.Type

export const SessionUsage = Schema.Struct({
	type: Schema.Literal("session_usage"),
	scope: Schema.Literal("recorded_requests"),
	session_id: SessionId,
	requests_started: NonNegativeInt,
	requests_settled: NonNegativeInt,
	unpriced_requests: NonNegativeInt,
	unreported_usage_requests: NonNegativeInt.annotate({
		description:
			"Settled requests whose token counts are unknown. A request that the provider answered with an error status it charges nothing for counts as 0 tokens and is not among them.",
	}),
	known_cost_micro_usd: Schema.NullOr(MicroUsd).annotate({
		description:
			"Known subtotal for recorded requests; null when no settled request has a known price. Unpriced and pending requests, and usage preceding recorded_since, are excluded.",
	}),
	recorded_usage: RecordedUsage,
	recorded_since: Schema.NullOr(Schema.DateTimeUtc),
})
export type SessionUsage = typeof SessionUsage.Type
