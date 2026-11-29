import * as Schema from "effect/Schema"
export { MicroUsd, ModelRequestCost } from "@checkfu/sdk/Schemas"
export { NonNegativeInt, NonEmptyString, PositiveInt } from "../Session/SessionTypes.ts"

export const UsageJson = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_384))

export const TokenCounts = {
	input_tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	output_tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	cache_read_input_tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	cache_creation_input_tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	cache_creation_5m_input_tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	cache_creation_1h_input_tokens: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}

export const emptyTokenCounts = {
	input_tokens: 0,
	output_tokens: 0,
	cache_read_input_tokens: 0,
	cache_creation_input_tokens: 0,
	cache_creation_5m_input_tokens: 0,
	cache_creation_1h_input_tokens: 0,
} as const
