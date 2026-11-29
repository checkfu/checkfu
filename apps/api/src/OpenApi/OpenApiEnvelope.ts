import type { OpenApiOperation, OpenApiParameter } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import { CREDENTIAL_HEADERS, TRANSPORT_HEADERS, isJsonArray, isJsonObject } from "./OpenApiTypes.ts"

const GROUPS = [
	["path", "path"],
	["query", "query"],
	["header", "headers"],
] as const

const child = (value: Schema.Json | undefined, key: string): Schema.Json | undefined =>
	isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined

const member = (schema: Schema.JsonObject, group: string, name: string): Schema.JsonObject => {
	const found = child(child(child(schema, "properties"), group), "properties")
	const own = child(found, name)
	return isJsonObject(own) ? own : {}
}

export const inputEnvelope = (operation: OpenApiOperation): Schema.JsonObject => {
	const supplied = operation.input_schema
	const properties: Record<string, Schema.Json> = {}
	const required: Array<string> = []
	for (const [location, group] of GROUPS) {
		const declared = operation.parameters.filter((parameter) => parameter.in === location)
		if (declared.length === 0) {
			continue
		}
		const needed = declared.filter((parameter) => parameter.required).map(({ name }) => name)
		properties[group] = {
			type: "object",
			properties: Object.fromEntries(
				declared.map((parameter) => [parameter.name, member(supplied, group, parameter.name)]),
			),
			...(needed.length === 0 ? {} : { required: needed }),
			additionalProperties: false,
		}
		if (needed.length > 0) {
			required.push(group)
		}
	}
	if (operation.body !== undefined) {
		const body = child(child(supplied, "properties"), "body")
		properties["body"] = isJsonObject(body) ? body : {}
		if (operation.body.required) {
			required.push("body")
		}
	}
	const definitions = child(supplied, "$defs")
	return {
		type: "object",
		properties,
		...(required.length === 0 ? {} : { required }),
		additionalProperties: false,
		...(isJsonObject(definitions) ? { $defs: definitions } : {}),
	}
}

const MAX_RESOLVE_DEPTH = 8
const DEFINITION = "#/$defs/"

const kindsOf = (
	schema: Schema.Json | undefined,
	definitions: Schema.Json | undefined,
	depth = 0,
): ReadonlySet<string> | "any" => {
	if (!isJsonObject(schema) || depth > MAX_RESOLVE_DEPTH) {
		return "any"
	}
	const kinds = new Set<string>()
	const ref = schema["$ref"]
	const declared = schema["type"]
	const branches = [schema["anyOf"], schema["oneOf"], schema["allOf"]].flatMap((list) =>
		isJsonArray(list) ? list : [],
	)
	const parts: Array<ReadonlySet<string> | "any"> = [
		...(typeof ref === "string"
			? [
					ref.startsWith(DEFINITION)
						? kindsOf(child(definitions, ref.slice(DEFINITION.length)), definitions, depth + 1)
						: ("any" as const),
				]
			: []),
		...branches.map((branch) => kindsOf(branch, definitions, depth + 1)),
	]
	for (const type of isJsonArray(declared) ? declared : declared === undefined ? [] : [declared]) {
		if (typeof type === "string") {
			kinds.add(type)
		}
	}
	for (const part of parts) {
		if (part === "any") {
			return "any"
		}
		part.forEach((kind) => kinds.add(kind))
	}
	return kinds.size === 0 ? "any" : kinds
}

const sendable = (
	parameter: OpenApiParameter,
	schema: Schema.JsonObject,
	definitions: Schema.Json | undefined,
): boolean => {
	const kinds = kindsOf(schema, definitions)
	if (
		parameter.style === "json" ||
		kinds === "any" ||
		[...kinds].some((kind) => kind !== "object")
	) {
		return true
	}
	return (
		parameter.in === "query" && (parameter.style === "form" || parameter.style === "deepObject")
	)
}

export const operationProblem = (operation: OpenApiOperation): string | undefined => {
	if ((operation.method === "get" || operation.method === "head") && operation.body !== undefined) {
		return `A ${operation.method.toUpperCase()} request cannot carry a body.`
	}
	for (const parameter of operation.parameters) {
		const lower = parameter.name.toLowerCase()
		if (
			parameter.in === "header" &&
			(CREDENTIAL_HEADERS.has(lower) || TRANSPORT_HEADERS.has(lower))
		) {
			return `The header "${parameter.name}" is set by the connection, never by the agent.`
		}
		const group = GROUPS.find(([location]) => location === parameter.in)?.[1] ?? parameter.in
		if (
			!sendable(
				parameter,
				member(operation.input_schema, group, parameter.name),
				child(operation.input_schema, "$defs"),
			)
		) {
			return `The ${parameter.in} parameter "${parameter.name}" takes an object, which cannot be sent there.`
		}
	}
	return undefined
}
