import { inputMember, schemaChild } from "@checkfu/authoring/openapi"
import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import * as JsonPointer from "effect/JsonPointer"
import type * as Schema from "effect/Schema"
import { validOperationPath } from "./OpenApiRequest.ts"
import {
	CREDENTIAL_HEADERS,
	DEFAULT_OPENAPI_LIMITS,
	TRANSPORT_HEADERS,
	isJsonArray,
	isJsonObject,
} from "./OpenApiTypes.ts"

const requiresObject = (schema: Schema.JsonObject, root: Schema.JsonObject): boolean => {
	const active = new Set<Schema.JsonObject>()
	const confirmed = new Set<Schema.JsonObject>()
	let remaining = DEFAULT_OPENAPI_LIMITS.maxCompiledLength
	const visit = (candidate: Schema.Json | undefined): boolean => {
		if (remaining-- <= 0 || !isJsonObject(candidate) || active.has(candidate)) {
			return false
		}
		if (confirmed.has(candidate)) {
			return true
		}
		if (active.size >= DEFAULT_OPENAPI_LIMITS.maxDepth) {
			return false
		}
		const type = candidate["type"]
		if (type === "object" || (isJsonArray(type) && type.length === 1 && type[0] === "object")) {
			return true
		}
		active.add(candidate)
		const reference = candidate["$ref"]
		const path = typeof reference === "string" ? JsonPointer.parseUriFragment(reference) : undefined
		const allOf = candidate["allOf"]
		const result =
			visit(path?.reduce<Schema.Json | undefined>(schemaChild, root)) ||
			(isJsonArray(allOf) && allOf.some(visit)) ||
			[candidate["anyOf"], candidate["oneOf"]].some(
				(branches) => isJsonArray(branches) && branches.length > 0 && branches.every(visit),
			)
		active.delete(candidate)
		if (result) {
			confirmed.add(candidate)
		}
		return result
	}
	return visit(schema)
}

export const operationProblem = (operation: OpenApiOperation): string | undefined => {
	if ((operation.method === "get" || operation.method === "head") && operation.body !== undefined) {
		return `A ${operation.method.toUpperCase()} request cannot carry a body.`
	}
	if (!validOperationPath(operation)) {
		return "Its path contains an invalid segment or an undeclared parameter."
	}
	for (const parameter of operation.parameters) {
		const lower = parameter.name.toLowerCase()
		if (
			parameter.in === "header" &&
			(CREDENTIAL_HEADERS.has(lower) || TRANSPORT_HEADERS.has(lower))
		) {
			return `The header "${parameter.name}" is set by the connection, never by the agent.`
		}
		const group = parameter.in === "header" ? "headers" : parameter.in
		const sendsObject =
			parameter.style === "json" ||
			(parameter.in === "query" && (parameter.style === "form" || parameter.style === "deepObject"))
		if (
			!sendsObject &&
			requiresObject(
				inputMember(operation.input_schema, group, parameter.name),
				operation.input_schema,
			)
		) {
			return `The ${parameter.in} parameter "${parameter.name}" takes an object, which cannot be sent there.`
		}
	}
	return undefined
}
