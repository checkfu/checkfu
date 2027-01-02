import { compile } from "@earendil-works/pi-schema"
import type { Validator } from "@earendil-works/pi-schema"
import { formats } from "@earendil-works/pi-schema/formats"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import { schemaShapeFault } from "./JsonSchemaShape.ts"

const validators = new WeakMap<Schema.JsonObject, Result.Result<Validator, unknown>>()

/** Compiles and WeakMap-caches a JSON Schema validator using Pi's standard format registry. */
export const compilePiSchema = (schema: Schema.JsonObject): Result.Result<Validator, unknown> => {
	const cached = validators.get(schema)
	if (cached !== undefined) {
		return cached
	}
	const shape = schemaShapeFault(schema)
	const result =
		shape === null ? Result.try(() => compile(schema, { formats })) : Result.fail(new Error(shape))
	validators.set(schema, result)
	return result
}

/** What is wrong with `input` under `schema`, with no value coerced, or `null` when it is valid. */
export const inputFault = (schema: Schema.JsonObject, input: Schema.JsonObject): string | null =>
	Result.match(compilePiSchema(schema), {
		onSuccess: (validator) => {
			const errors = validator.errors(input)
			return errors.length === 0
				? null
				: errors
						.slice(0, 5)
						.map(({ path, message }) => `${path === "" ? "input" : path}: ${message}`)
						.join("; ")
		},
		onFailure: (cause) => (cause instanceof Error ? cause.message : String(cause)),
	})

/** Returns the compilation error message for an unusable JSON Schema, or `null` if valid. */
export const schemaFault = (schema: Schema.JsonObject): string | null =>
	Result.match(compilePiSchema(schema), {
		onSuccess: () => null,
		onFailure: (cause) => (cause instanceof Error ? cause.message : String(cause)),
	})
