import { EvalCase, EvalCaseResult, EvalGrade, EvalGrader } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"

/** An eval set version's cases and graders, as one JSON column. */
export const EvalSetBody = Schema.Struct({
	cases: Schema.Array(EvalCase),
	graders: Schema.Array(EvalGrader),
})
/** An eval set version's cases and graders. */
export type EvalSetBody = typeof EvalSetBody.Type

/** How one case of an eval run started: in a session with the message that runs it, or refused with why. */
export const EvalCaseLaunch = Schema.Union([
	Schema.TaggedStruct("Started", {
		case_id: Schema.String,
		session_id: Schema.String,
		event_id: Schema.String,
		grading_until: Schema.optionalKey(Schema.Int),
		answered: Schema.optionalKey(
			Schema.Array(EvalGrade).annotate({
				description:
					"The grades of the first graders while a later one is still to answer, kept so none is asked twice.",
			}),
		),
		waiting_reason: Schema.optionalKey(Schema.String),
		grades: Schema.optionalKey(
			Schema.Array(EvalGrade).annotate({
				description: "The grades of the settled run, kept so a model or a script grades it once.",
			}),
		),
	}),
	Schema.TaggedStruct("Refused", {
		case_id: Schema.String,
		session_id: Schema.NullOr(Schema.String),
		reason: Schema.String,
		refused_at: Schema.optionalKey(Schema.Int),
	}),
])
/** How one case of an eval run started. */
export type EvalCaseLaunch = typeof EvalCaseLaunch.Type

const EvalCaseLaunches = Schema.Array(EvalCaseLaunch)
const EvalCaseResults = Schema.Array(EvalCaseResult)

export const encodeEvalSetBody = Schema.encodeSync(Schema.fromJsonString(EvalSetBody))
export const decodeEvalSetBody = Schema.decodeUnknownEffect(Schema.fromJsonString(EvalSetBody))
export const encodeEvalCaseLaunches = Schema.encodeSync(Schema.fromJsonString(EvalCaseLaunches))
export const decodeEvalCaseLaunches = Schema.decodeUnknownEffect(
	Schema.fromJsonString(EvalCaseLaunches),
)
export const encodeEvalCaseResults = Schema.encodeSync(Schema.fromJsonString(EvalCaseResults))
export const decodeEvalCaseResults = Schema.decodeUnknownEffect(
	Schema.fromJsonString(EvalCaseResults),
)
