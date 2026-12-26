import * as Schema from "effect/Schema"

const MAX_OUTPUT_SCHEMA_RETRIES = 5

/** The most validation errors kept on a graded reply. */
export const MAX_OUTPUT_ERRORS = 8

/** The most characters one kept validation error takes. */
export const MAX_OUTPUT_ERROR_LENGTH = 512

/** The JSON Schema a turn's final reply must match, and how many correction rounds it may spend. */
export const TurnOutputContract = Schema.Struct({
	schema: Schema.JsonObject,
	retries: Schema.Int.check(
		Schema.isGreaterThanOrEqualTo(0),
		Schema.isLessThanOrEqualTo(MAX_OUTPUT_SCHEMA_RETRIES),
	),
})
export type TurnOutputContract = typeof TurnOutputContract.Type

/** A turn's final reply checked against its output schema. */
export const TurnOutput = Schema.Struct({
	status: Schema.Literals(["valid", "invalid"]),
	value: Schema.NullOr(Schema.Json),
	attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
	errors: Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_OUTPUT_ERROR_LENGTH))).check(
		Schema.isMaxLength(MAX_OUTPUT_ERRORS),
	),
})
export type TurnOutput = typeof TurnOutput.Type

/** What a run and its session.status_idle event say of the check, without the reply's value. */
export const outputGrade = ({ status, attempts, errors }: TurnOutput) => ({
	status,
	attempts,
	errors,
})
