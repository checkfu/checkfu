import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { MAX_OUTPUT_ERROR_LENGTH, MAX_OUTPUT_ERRORS } from "../Protocol/TurnOutput.ts"
import type { TurnOutput } from "../Protocol/TurnOutput.ts"
import { compilePiSchema } from "./PiSchemaFault.ts"

const FENCE = "```"

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const jsonText = (text: string): string => {
	const trimmed = text.trim()
	const open = trimmed.indexOf(FENCE)
	if (open === -1) {
		return trimmed
	}
	const close = trimmed.indexOf(FENCE, open + FENCE.length)
	if (close === -1 || trimmed.indexOf(FENCE, close + FENCE.length) !== -1) {
		return trimmed
	}
	const inner = trimmed.slice(open + FENCE.length, close)
	const newline = inner.indexOf("\n")
	return (newline === -1 ? inner : inner.slice(newline + 1)).trim()
}

const bounded = (errors: ReadonlyArray<string>): Array<string> =>
	errors
		.slice(0, MAX_OUTPUT_ERRORS)
		.map((error) =>
			error.length > MAX_OUTPUT_ERROR_LENGTH
				? `${error.slice(0, MAX_OUTPUT_ERROR_LENGTH - 3)}...`
				: error,
		)

/**
 * Checks a reply against a JSON Schema. The reply is the JSON value itself, or holds it in one fenced code block.
 */
export const gradeReply = (
	text: string,
	schema: Schema.JsonObject,
): Omit<TurnOutput, "attempts"> => {
	const compiled = compilePiSchema(schema)
	if (Result.isFailure(compiled)) {
		return { status: "invalid", value: null, errors: ["The output schema does not compile."] }
	}
	const parsed = decodeJson(jsonText(text))
	if (Option.isNone(parsed)) {
		return { status: "invalid", value: null, errors: ["The reply is not valid JSON."] }
	}
	const errors = compiled.success.errors(parsed.value)
	return errors.length === 0
		? { status: "valid", value: parsed.value, errors: [] }
		: {
				status: "invalid",
				value: null,
				errors: bounded(
					errors.map(({ path, message }) => `${path === "" ? "/" : path}: ${message}`),
				),
			}
}
