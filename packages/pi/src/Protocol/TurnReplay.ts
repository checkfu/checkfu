import * as Schema from "effect/Schema"

/** Why a replayed call runs nothing: every call of a replayed turn is answered from its recording. */
export const REPLAYED = "Replayed from the recorded turn; the tool did not run."
/** The result of a call the recorded turn did not make. */
export const NOT_RECORDED =
	"The recorded turn made no such call with these arguments, so the replay has no result for it. The tool did not run."

/** A tool call of a recorded turn, by the name the model called it, and the text of the result it got. */
export const TurnReplayCall = Schema.Struct({
	name: Schema.String,
	input: Schema.JsonObject,
	content: Schema.String,
	is_error: Schema.Boolean,
})
/** A tool call of a recorded turn and its result. */
export type TurnReplayCall = typeof TurnReplayCall.Type
