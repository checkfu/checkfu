import * as Schema from "effect/Schema"
import { ModelRequestCost, NonEmptyString, NonNegativeInt, PositiveInt } from "./ProtocolSchemas.ts"
import { TokenCounts, UsageJson } from "./Usage.ts"

export const ModelSpendStopReason = Schema.Literals(["budget_reached", "budget_unavailable"])

export const beginModelUsageInput = {
	session_id: NonEmptyString,
	request_id: NonEmptyString,
	turn: PositiveInt,
	provider: NonEmptyString,
	model: NonEmptyString,
	pricing_json: UsageJson,
	/** The most the request can cost at its saved price, its whole input plus its largest output; absent when unpriced. */
	max_cost_micro_usd: Schema.optionalKey(NonNegativeInt),
	/** Machine time, start and setup included, of the turn's tool calls so far: the session records it only when the turn's events arrive. */
	turn_machine_ms: Schema.optionalKey(NonNegativeInt),
}

export const settleModelUsageInput = {
	session_id: NonEmptyString,
	request_id: NonEmptyString,
	usage_known: Schema.Boolean,
	close_unadmitted: Schema.optionalKey(Schema.Literal(true)),
	cost: ModelRequestCost,
	...TokenCounts,
}
