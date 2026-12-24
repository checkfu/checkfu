import { ErrorType, ErrorMessage, ModelUsage } from "./ProtocolSchemas.ts"
import * as Schema from "effect/Schema"

export const ModelStopReason = Schema.Struct({
	type: Schema.Literals(["end_turn", "budget_reached", "refusal", "tool_limit"]),
})
export type ModelStopReason = typeof ModelStopReason.Type

export const TurnFailed = Schema.TaggedStruct("TurnFailed", {
	error_type: ErrorType,
	message: ErrorMessage,
	terminal: Schema.Boolean,
	model_usage: Schema.optionalKey(ModelUsage),
})
export type TurnFailed = typeof TurnFailed.Type

export const TurnInterrupted = Schema.TaggedStruct("TurnInterrupted", {
	model_usage: Schema.optionalKey(ModelUsage),
})
export type TurnInterrupted = typeof TurnInterrupted.Type
