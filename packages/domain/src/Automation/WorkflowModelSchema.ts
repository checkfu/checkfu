import * as Schema from "effect/Schema"

const object = Schema.is(Schema.JsonObject)
const stringList = Schema.is(Schema.Array(Schema.String))
const utf8 = new TextEncoder()
const annotations = new Set(["type", "title", "description"])

const knownFields = (schema: Schema.JsonObject, fields: ReadonlyArray<string>) =>
	Object.keys(schema).every((key) => annotations.has(key) || fields.includes(key)) &&
	[schema.title, schema.description].every(
		(value) => value === undefined || typeof value === "string",
	)

const supported = (value: Schema.Json, depth: number): boolean => {
	if (!object(value) || depth > 8) {
		return false
	}
	if (value.type === "object") {
		const { properties, required, additionalProperties } = value
		return (
			knownFields(value, ["properties", "required", "additionalProperties"]) &&
			object(properties) &&
			stringList(required) &&
			additionalProperties === false &&
			Object.keys(properties).length === new Set(required).size &&
			required.length === Object.keys(properties).length &&
			required.every((key) => Object.hasOwn(properties, key)) &&
			Object.values(properties).every((child) => supported(child, depth + 1))
		)
	}
	if (value.type === "array") {
		return (
			knownFields(value, ["items"]) &&
			value.items !== undefined &&
			supported(value.items, depth + 1)
		)
	}
	return (
		["string", "number", "integer", "boolean", "null"].some((type) => type === value.type) &&
		knownFields(value, [])
	)
}

export const isWorkflowOutputSchema = (schema: Schema.JsonObject): boolean =>
	schema.type === "object" &&
	utf8.encode(JSON.stringify(schema)).byteLength <= 8192 &&
	supported(schema, 1)

const array = Schema.is(Schema.Array(Schema.Json))

const matches = (schema: Schema.Json, value: Schema.Json): boolean => {
	if (!object(schema)) {
		return false
	}
	switch (schema.type) {
		case "object": {
			const { properties } = schema
			return (
				object(properties) &&
				object(value) &&
				Object.keys(value).length === Object.keys(properties).length &&
				Object.entries(properties).every(
					([key, child]) => Object.hasOwn(value, key) && matches(child, value[key] ?? null),
				)
			)
		}
		case "array":
			return (
				array(value) &&
				schema.items !== undefined &&
				value.every((item) => matches(schema.items ?? null, item))
			)
		case "integer":
			return typeof value === "number" && Number.isSafeInteger(value)
		case "null":
			return value === null
		default:
			return typeof value === schema.type
	}
}

export const matchesWorkflowOutputSchema = (
	schema: Schema.JsonObject,
	value: Schema.Json,
): boolean => isWorkflowOutputSchema(schema) && matches(schema, value)
