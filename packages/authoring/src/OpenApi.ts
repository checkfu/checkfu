import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type { OpenApiOperation, OpenApiParameter } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const parameterGroups = [
	["path", "path"],
	["query", "query"],
	["header", "headers"],
] as const

const scalar: Schema.JsonObject = { type: ["string", "number", "boolean"] }
const scalarArray: Schema.JsonObject = { type: "array", items: scalar }
const flatObject: Schema.JsonObject = { type: "object", additionalProperties: scalar }
const values: Schema.JsonObject = { anyOf: [scalar, scalarArray] }
const formValues: Schema.JsonObject = { anyOf: [scalar, scalarArray, flatObject] }

export const schemaChild = (value: Schema.Json | undefined, key: string): Schema.Json | undefined =>
	isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined

export const inputMember = (
	schema: Schema.JsonObject,
	group: string,
	name: string,
): Schema.JsonObject => {
	const found = schemaChild(schemaChild(schemaChild(schema, "properties"), group), "properties")
	const own = schemaChild(found, name)
	return isJsonObject(own) ? own : {}
}

type ParameterScalar = string | number | boolean
const isParameterScalar = (value: unknown): value is ParameterScalar =>
	typeof value === "string" ||
	typeof value === "boolean" ||
	(typeof value === "number" && Number.isFinite(value))

export const requiredFixedOpenApiParameters = (
	operation: typeof OpenApiOperation.Encoded,
	group: "query" | "headers",
): Readonly<Record<string, ParameterScalar>> => {
	const location = group === "headers" ? "header" : "query"
	return Object.fromEntries(
		operation.parameters.flatMap(({ in: source, name, required }) => {
			if (source !== location || !required) {
				return []
			}
			const schema = inputMember(operation.input_schema, group, name)
			const constant = schema["const"]
			if (isParameterScalar(constant)) {
				return [[name, constant] as const]
			}
			const values = schema["enum"]
			return Array.isArray(values) && values.length === 1 && isParameterScalar(values[0])
				? [[name, values[0]] as const]
				: []
		}),
	)
}

const parameterSchema = (
	parameter: OpenApiParameter,
	declared: Schema.JsonObject,
): Schema.JsonObject => {
	if (parameter.style === "json") {
		return declared
	}
	const allowed =
		parameter.in === "query" && parameter.style === "deepObject"
			? flatObject
			: parameter.in === "query" && parameter.style === "form"
				? formValues
				: values
	if (Object.keys(declared).length === 0) {
		return allowed
	}
	const allOf = declared["allOf"]
	const parts: ReadonlyArray<Schema.Json> = Array.isArray(allOf) ? allOf : []
	const canonical = canonicalJson(allowed)
	if (
		canonicalJson(declared) === canonical ||
		parts.some((part) => canonicalJson(part) === canonical)
	) {
		return declared
	}
	return allOf !== undefined && !Array.isArray(allOf)
		? { allOf: [allowed, declared] }
		: Object.fromEntries([...Object.entries(declared), ["allOf", [allowed, ...parts]]])
}

export const inputEnvelope = (
	operation: Omit<OpenApiOperation, "input_schema"> & {
		readonly input_schema?: Schema.JsonObject
	},
): Schema.JsonObject => {
	const supplied = operation.input_schema ?? {}
	const properties: Record<string, Schema.Json> = {}
	const required: Array<string> = []
	for (const [location, group] of parameterGroups) {
		const declared = operation.parameters.filter((parameter) => parameter.in === location)
		if (declared.length === 0) {
			continue
		}
		const needed = declared.filter((parameter) => parameter.required).map(({ name }) => name)
		properties[group] = {
			type: "object",
			properties: Object.fromEntries(
				declared.map((parameter) => [
					parameter.name,
					parameterSchema(parameter, inputMember(supplied, group, parameter.name)),
				]),
			),
			...(needed.length === 0 ? {} : { required: needed }),
			additionalProperties: false,
		}
		if (needed.length > 0) {
			required.push(group)
		}
	}
	if (operation.body !== undefined) {
		const body = schemaChild(schemaChild(supplied, "properties"), "body")
		properties["body"] = isJsonObject(body) ? body : {}
		if (operation.body.required) {
			required.push("body")
		}
	}
	const definitions = schemaChild(supplied, "$defs")
	return {
		type: "object",
		properties,
		...(required.length === 0 ? {} : { required }),
		additionalProperties: false,
		...(isJsonObject(definitions) ? { $defs: definitions } : {}),
	}
}
