import * as Schema from "effect/Schema"

export const MAX_VERIFY_SECONDS = 600
export const DEFAULT_VERIFY_SECONDS = 120
export const MAX_VERIFY_OUTPUT_EXCERPT = 4000

/** A command run in the session's machine after a turn ends, to check what the agent did. */
export const RunVerifyStep = Schema.Struct({
	command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
	timeout_seconds: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_VERIFY_SECONDS })),
	),
	cwd: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
	env: Schema.optionalKey(
		Schema.Record(
			Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)),
			Schema.String.check(Schema.isMaxLength(4096)),
		),
	),
})
export type RunVerifyStep = typeof RunVerifyStep.Type

/**
 * What a verify step found. `error`: the command could not be run at all, so `exit_code` is null. It never changes how
 * the run itself ended.
 */
export const RunVerification = Schema.Struct({
	status: Schema.Literals(["passed", "failed", "timed_out", "error"]),
	exit_code: Schema.NullOr(Schema.Int),
	duration_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	output_excerpt: Schema.String.check(Schema.isMaxLength(MAX_VERIFY_OUTPUT_EXCERPT)),
})
export type RunVerification = typeof RunVerification.Type

/** The end of `output`, which is where a test runner prints its summary. */
export const verifyOutputExcerpt = (output: string): string =>
	output.length <= MAX_VERIFY_OUTPUT_EXCERPT
		? output
		: output.slice(output.length - MAX_VERIFY_OUTPUT_EXCERPT)
