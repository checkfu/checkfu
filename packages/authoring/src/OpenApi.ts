import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const parameterGroups = [
	["path", "path"],
	["query", "query"],
	["header", "headers"],
] as const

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
				declared.map((parameter) => [parameter.name, inputMember(supplied, group, parameter.name)]),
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
