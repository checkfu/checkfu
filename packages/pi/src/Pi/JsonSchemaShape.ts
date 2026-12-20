import type * as Schema from "effect/Schema"

const JSON_TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"])

const SCHEMA_KEYWORDS = [
	"items",
	"additionalItems",
	"additionalProperties",
	"unevaluatedItems",
	"unevaluatedProperties",
	"contains",
	"propertyNames",
	"not",
	"if",
	"then",
	"else",
] as const
// Definitions under $defs are left to the compiler, which reads only those a $ref reaches: a document's
// unused definitions do not make the schema unusable.
const SCHEMA_MAP_KEYWORDS = ["properties", "patternProperties", "dependentSchemas"] as const
const SCHEMA_LIST_KEYWORDS = ["prefixItems", "allOf", "anyOf", "oneOf"] as const
const COUNT_KEYWORDS = [
	"minLength",
	"maxLength",
	"minItems",
	"maxItems",
	"minProperties",
	"maxProperties",
	"minContains",
	"maxContains",
] as const
const NUMBER_KEYWORDS = ["minimum", "maximum"] as const
// Older drafts write exclusiveMinimum and exclusiveMaximum as booleans beside minimum and maximum.
const BOUND_KEYWORDS = ["exclusiveMinimum", "exclusiveMaximum"] as const
const STRING_KEYWORDS = [
	"pattern",
	"format",
	"title",
	"description",
	"$ref",
	"$id",
	"$schema",
	"$anchor",
	"$comment",
] as const
const BOOLEAN_KEYWORDS = ["uniqueItems", "readOnly", "writeOnly", "deprecated"] as const

const isRecord = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const isList = (value: Schema.Json | undefined): value is Schema.JsonArray => Array.isArray(value)

const isCount = (value: Schema.Json) =>
	typeof value === "number" && Number.isInteger(value) && value >= 0

const at = (path: string, keyword: string) =>
	`${path}/${keyword.replaceAll("~", "~0").replaceAll("/", "~1")}`

const patternFault = (pattern: string): boolean => {
	try {
		new RegExp(pattern, "u")
		return false
	} catch {
		return true
	}
}

/**
 * The first keyword of `schema` whose value no JSON Schema allows, named by its JSON Pointer, or null.
 * A validator compiles such a schema without complaint and then fails every value against it.
 */
export const schemaShapeFault = (schema: Schema.Json, path = ""): string | null => {
	if (typeof schema === "boolean") {
		return null
	}
	if (!isRecord(schema)) {
		return `${path || "/"} is not a schema: a schema is an object or a boolean.`
	}
	const type = schema["type"]
	if (type !== undefined) {
		const names = isList(type) ? type : [type]
		const unknown = names.find((name) => typeof name !== "string" || !JSON_TYPES.has(name))
		if (names.length === 0 || unknown !== undefined || new Set(names).size !== names.length) {
			return `${at(path, "type")} is ${JSON.stringify(type)}: it names null, boolean, object, array, number, integer or string, once each.`
		}
	}
	const required = schema["required"]
	if (
		required !== undefined &&
		!(isList(required) && required.every((name) => typeof name === "string"))
	) {
		return `${at(path, "required")} is not a list of property names.`
	}
	const enumValues = schema["enum"]
	if (enumValues !== undefined && !isList(enumValues)) {
		return `${at(path, "enum")} is not a list.`
	}
	for (const keyword of COUNT_KEYWORDS) {
		if (schema[keyword] !== undefined && !isCount(schema[keyword])) {
			return `${at(path, keyword)} is not a whole number of 0 or more.`
		}
	}
	for (const keyword of NUMBER_KEYWORDS) {
		if (schema[keyword] !== undefined && typeof schema[keyword] !== "number") {
			return `${at(path, keyword)} is not a number.`
		}
	}
	for (const keyword of BOUND_KEYWORDS) {
		const value = schema[keyword]
		if (value !== undefined && typeof value !== "number" && typeof value !== "boolean") {
			return `${at(path, keyword)} is not a number.`
		}
	}
	const multipleOf = schema["multipleOf"]
	if (multipleOf !== undefined && !(typeof multipleOf === "number" && multipleOf > 0)) {
		return `${at(path, "multipleOf")} is not a number above 0.`
	}
	for (const keyword of STRING_KEYWORDS) {
		if (schema[keyword] !== undefined && typeof schema[keyword] !== "string") {
			return `${at(path, keyword)} is not a string.`
		}
	}
	const pattern = schema["pattern"]
	if (typeof pattern === "string" && patternFault(pattern)) {
		return `${at(path, "pattern")} is not a regular expression.`
	}
	for (const keyword of BOOLEAN_KEYWORDS) {
		if (schema[keyword] !== undefined && typeof schema[keyword] !== "boolean") {
			return `${at(path, keyword)} is not true or false.`
		}
	}
	const dependentRequired = schema["dependentRequired"]
	if (
		dependentRequired !== undefined &&
		!(
			isRecord(dependentRequired) &&
			Object.values(dependentRequired).every(
				(names) => isList(names) && names.every((name) => typeof name === "string"),
			)
		)
	) {
		return `${at(path, "dependentRequired")} does not map each property to a list of property names.`
	}
	for (const keyword of SCHEMA_KEYWORDS) {
		const value = schema[keyword]
		if (value === undefined) {
			continue
		}
		// Older drafts write a tuple's items as a list of schemas.
		const fault =
			keyword === "items" && isList(value)
				? listFault(value, at(path, keyword))
				: schemaShapeFault(value, at(path, keyword))
		if (fault !== null) {
			return fault
		}
	}
	for (const keyword of SCHEMA_MAP_KEYWORDS) {
		const value = schema[keyword]
		if (value === undefined) {
			continue
		}
		if (!isRecord(value)) {
			return `${at(path, keyword)} is not an object of schemas.`
		}
		for (const [name, member] of Object.entries(value)) {
			const fault = schemaShapeFault(member, at(at(path, keyword), name))
			if (fault !== null) {
				return fault
			}
		}
	}
	for (const keyword of SCHEMA_LIST_KEYWORDS) {
		const value = schema[keyword]
		if (value === undefined) {
			continue
		}
		if (!isList(value) || value.length === 0) {
			return `${at(path, keyword)} is not a list of schemas.`
		}
		const fault = listFault(value, at(path, keyword))
		if (fault !== null) {
			return fault
		}
	}
	return null
}

const listFault = (schemas: Schema.JsonArray, path: string): string | null => {
	for (const [index, member] of schemas.entries()) {
		const fault = schemaShapeFault(member, `${path}/${index}`)
		if (fault !== null) {
			return fault
		}
	}
	return null
}
