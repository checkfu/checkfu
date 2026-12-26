import type { ExcludedOperation, GeneratedToolDescriptor } from "@checkfu/mcp/GeneratedRuntime"
import type { Forge, Json, Method, Type } from "@cloudflare/forge"
import * as Schema from "effect/Schema"
import { buildSurfaceCatalog, isJsonArray } from "./SurfaceCatalog.ts"
import type { GeneratedFile, SurfaceOperation } from "./SurfaceCatalog.ts"

type JsonRecord = Readonly<Record<string, Json>>

const MCP_EXTENSION = "x-checkfu-mcp"
const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u
const SCHEMA_REF_PREFIX = "#/components/schemas/"
const JSON_MEDIA_TYPE = "application/json"
const IDEMPOTENCY_HEADER = "idempotency-key"
const SCALAR_TYPES = new Set(["string", "integer", "number", "boolean"])

const isJsonRecord = (value: Json | undefined): value is JsonRecord =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const parseDocument = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
)

const recordAt = (value: Json | undefined, key: string): JsonRecord | undefined => {
	if (!isJsonRecord(value)) {
		return undefined
	}
	const child = value[key]
	return isJsonRecord(child) ? child : undefined
}

const isSecret = (
	schema: Json | undefined,
	components: JsonRecord,
	seen: ReadonlySet<string>,
): boolean => {
	if (!isJsonRecord(schema)) {
		return false
	}
	if (schema["format"] === "password") {
		return true
	}
	const composed = ["anyOf", "oneOf", "allOf", "items", "additionalProperties"].flatMap((key) => {
		const members = schema[key]
		return Array.isArray(members)
			? members.map((member: Json): Json => member)
			: isJsonRecord(members)
				? [members]
				: []
	})
	if (composed.some((member: Json) => isSecret(member, components, seen))) {
		return true
	}
	const ref = schema["$ref"]
	return (
		typeof ref === "string" &&
		ref.startsWith(SCHEMA_REF_PREFIX) &&
		!seen.has(ref) &&
		isSecret(components[ref.slice(SCHEMA_REF_PREFIX.length)], components, new Set([...seen, ref]))
	)
}

const validateNoSecrets = (
	value: Json,
	components: JsonRecord,
	label: string,
	visited: Set<string>,
): void => {
	if (isJsonArray(value)) {
		for (const item of value) {
			validateNoSecrets(item, components, label, visited)
		}
		return
	}
	if (!isJsonRecord(value)) {
		return
	}
	const ref = value["$ref"]
	if (typeof ref === "string" && ref.startsWith(SCHEMA_REF_PREFIX)) {
		const name = ref.slice(SCHEMA_REF_PREFIX.length)
		if (!visited.has(name)) {
			visited.add(name)
			const component = components[name]
			if (component === undefined) {
				throw new Error(`${label}: unresolved schema reference ${SCHEMA_REF_PREFIX}${name}.`)
			}
			validateNoSecrets(component, components, label, visited)
		}
	}
	const properties = value["properties"]
	const secrets = isJsonRecord(properties)
		? Object.keys(properties).filter((name) =>
				isSecret(recordAt(properties, name), components, new Set()),
			)
		: []
	const required = value["required"]
	const demanded = secrets.find((name) => Array.isArray(required) && required.includes(name))
	if (demanded !== undefined) {
		throw new Error(
			`${label}: MCP tools cannot take the secret ${JSON.stringify(demanded)}, which this operation requires. Set "${MCP_EXTENSION}" to false for this operation.`,
		)
	}
	const extra = value["additionalProperties"]
	if (secrets.length > 0 && extra !== false) {
		throw new Error(
			`${label}: MCP tools cannot leave out the secret ${JSON.stringify(secrets[0])} from an object that accepts other keys, because the key would still be accepted. Close the object or set "${MCP_EXTENSION}" to false for this operation.`,
		)
	}
	for (const [key, child] of Object.entries(value)) {
		if (key === "properties" && isJsonRecord(child)) {
			for (const [name, schema] of Object.entries(child)) {
				if (!secrets.includes(name)) {
					validateNoSecrets(schema, components, label, visited)
				}
			}
		} else {
			validateNoSecrets(child, components, label, visited)
		}
	}
}

/** The fields a caller may send: all but a secret or a field no value fits. */
const openFields = (
	properties: JsonRecord,
	components: JsonRecord,
): ReadonlyArray<readonly [string, Json]> =>
	Object.entries(properties).filter(
		([, field]) =>
			!(isJsonRecord(field) && "not" in field) && !isSecret(field, components, new Set()),
	)

/** The JSON a schema accepts, written as a TypeScript type. A secret or a field no value fits is left out. */
const typeText = (
	schema: Json | undefined,
	components: JsonRecord,
	seen: ReadonlySet<string> = new Set(),
): string => {
	if (!isJsonRecord(schema)) {
		return "unknown"
	}
	const text = (child: Json | undefined) => typeText(child, components, seen)
	const ref = schema["$ref"]
	if (typeof ref === "string") {
		const name = ref.slice(SCHEMA_REF_PREFIX.length)
		return seen.has(name) ? name : typeText(components[name], components, new Set([...seen, name]))
	}
	const members = schema["anyOf"] ?? schema["oneOf"]
	if (isJsonArray(members)) {
		return [...new Set(members.map(text))].join(" | ")
	}
	if (isJsonArray(schema["enum"])) {
		return schema["enum"].map((value) => JSON.stringify(value)).join(" | ")
	}
	if (schema["const"] !== undefined) {
		return JSON.stringify(schema["const"])
	}
	if (schema["type"] === "array") {
		const item = text(schema["items"])
		return item.includes(" | ") ? `(${item})[]` : `${item}[]`
	}
	const properties = schema["properties"]
	if (isJsonRecord(properties)) {
		const required = schema["required"]
		const fields = openFields(properties, components).map(
			([name, field]) =>
				`${name}${isJsonArray(required) && required.includes(name) ? "" : "?"}: ${text(field)}`,
		)
		return `{ ${fields.join(", ")} }`
	}
	if (schema["type"] === "object") {
		const value = schema["additionalProperties"]
		return `Record<string, ${isJsonRecord(value) ? text(value) : "unknown"}>`
	}
	const type = schema["type"]
	return typeof type === "string" ? type : "unknown"
}

/** What each field at the top of a body or a query means, one line for each field the API describes. */
const fieldTexts = (object: Json | undefined, components: JsonRecord): string => {
	const resolve = (schema: Json | undefined): JsonRecord => {
		const ref = isJsonRecord(schema) ? schema["$ref"] : undefined
		return typeof ref === "string"
			? resolve(components[ref.slice(SCHEMA_REF_PREFIX.length)])
			: isJsonRecord(schema)
				? schema
				: {}
	}
	return openFields(recordAt(resolve(object), "properties") ?? {}, components)
		.flatMap(([name, field]) => {
			const own = isJsonRecord(field) ? field["description"] : undefined
			const description = own ?? resolve(field)["description"]
			return typeof description === "string" ? [`${name}: ${description}`] : []
		})
		.join("\n")
}

interface Parameter {
	readonly name: string
	readonly in: string
	readonly required: boolean
	readonly schema: JsonRecord
}

const readParameters = (
	pathItem: JsonRecord,
	operation: JsonRecord,
	label: string,
): Array<Parameter> => {
	if (pathItem["parameters"] !== undefined) {
		throw new Error(`${label}: parameters declared on the path item are not supported.`)
	}
	const source = operation["parameters"] ?? []
	if (!Array.isArray(source)) {
		throw new Error(`${label}: parameters must be an array.`)
	}
	return (source as ReadonlyArray<Json>).map((raw) => {
		if (!isJsonRecord(raw) || typeof raw["name"] !== "string" || typeof raw["in"] !== "string") {
			throw new Error(`${label}: unsupported parameter ${JSON.stringify(raw)}.`)
		}
		const schema = raw["schema"]
		return {
			name: raw["name"],
			in: raw["in"],
			required: raw["required"] === true,
			schema: {
				...(isJsonRecord(schema) ? schema : {}),
				...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
			},
		}
	})
}

const parameterObject = (parameters: ReadonlyArray<Parameter>) => ({
	type: "object",
	properties: Object.fromEntries(parameters.map((parameter) => [parameter.name, parameter.schema])),
	required: parameters.flatMap((parameter) => (parameter.required ? [parameter.name] : [])),
	additionalProperties: false,
})

const readExposure = (method: Method, label: string) => {
	const raw = method.extension(MCP_EXTENSION)
	if (raw === false) {
		return undefined
	}
	if (!isJsonRecord(raw) || typeof raw["name"] !== "string") {
		throw new Error(
			`${label}: declare "${MCP_EXTENSION}" as { name } to expose this operation as an MCP tool, or false to leave it out.`,
		)
	}
	if (!MCP_TOOL_NAME_PATTERN.test(raw["name"])) {
		throw new Error(`${label}: MCP tool name ${JSON.stringify(raw["name"])} is not valid.`)
	}
	return {
		name: raw["name"],
		readOnly: raw["readOnly"] === true,
		destructive: typeof raw["destructive"] === "boolean" ? raw["destructive"] : undefined,
	}
}

const isObjectType = (type: Type): boolean => {
	switch (type.kind) {
		case "object":
			return true
		case "model":
			return isObjectType(type.model.type)
		case "union":
		case "intersection":
			return type.members.every((member) => isObjectType(member))
		default:
			return false
	}
}

const toMcpHttpMethod = (raw: string, label: string): GeneratedToolDescriptor["method"] => {
	switch (raw.toUpperCase()) {
		case "GET":
			return "GET"
		case "HEAD":
			return "HEAD"
		case "POST":
			return "POST"
		case "PUT":
			return "PUT"
		case "PATCH":
			return "PATCH"
		case "DELETE":
			return "DELETE"
		case "OPTIONS":
			return "OPTIONS"
		default:
			throw new Error(`${label}: unsupported HTTP method ${JSON.stringify(raw)} for MCP tool.`)
	}
}

const projectOperation = (
	operation: SurfaceOperation,
	paths: JsonRecord,
	components: JsonRecord,
): GeneratedToolDescriptor | undefined => {
	const { method, httpMethod } = operation
	const label = `${httpMethod} ${method.path}`
	const exposure = readExposure(method, label)
	if (exposure === undefined) {
		return undefined
	}
	if (
		!method.responses.every(
			(response) =>
				response.contents.every((content) => content.isJson) &&
				response.json !== undefined &&
				isObjectType(response.json.type),
		)
	) {
		throw new Error(
			`${label}: MCP tools return a JSON object. Set "${MCP_EXTENSION}" to false for this operation.`,
		)
	}
	const pathItem = recordAt(paths, method.path)
	const rawOperation = recordAt(pathItem, httpMethod.toLowerCase())
	if (pathItem === undefined || rawOperation === undefined) {
		throw new Error(`${label}: operation is missing from the OpenAPI document.`)
	}

	const parameters = readParameters(pathItem, rawOperation, label)
	const idempotencyParameter = (parameter: (typeof parameters)[number]) =>
		parameter.in === "header" && parameter.name.toLowerCase() === IDEMPOTENCY_HEADER
	for (const parameter of parameters) {
		const type = parameter.schema["type"]
		const constValue = parameter.schema["const"]
		const itemType = recordAt(parameter.schema, "items")?.["type"]
		const scalar =
			(typeof type === "string" && SCALAR_TYPES.has(type)) ||
			typeof constValue === "string" ||
			typeof constValue === "number" ||
			typeof constValue === "boolean"
		const scalarArray =
			type === "array" && typeof itemType === "string" && SCALAR_TYPES.has(itemType)
		const forwarded =
			parameter.in === "path"
				? type === "string" || typeof constValue === "string"
				: parameter.in === "query"
					? scalar || scalarArray
					: idempotencyParameter(parameter)
		if (!forwarded) {
			throw new Error(
				`${label}: MCP tools cannot send the ${parameter.in} parameter ${JSON.stringify(parameter.name)}. Set "${MCP_EXTENSION}" to false for this operation.`,
			)
		}
	}
	const pathParameters = parameters.filter((parameter) => parameter.in === "path")
	const queryParameters = parameters.filter((parameter) => parameter.in === "query")
	const isGet = httpMethod === "GET"
	const readOnly = isGet || exposure.readOnly
	const idempotencyHeader = parameters.find(idempotencyParameter)

	const properties: Record<string, Json> = {}
	const required: Array<string> = []
	if (pathParameters.length > 0) {
		properties["path"] = parameterObject(pathParameters)
		required.push("path")
	}
	if (queryParameters.length > 0) {
		properties["query"] = parameterObject(queryParameters)
		if (queryParameters.some((parameter) => parameter.required)) {
			required.push("query")
		}
	}
	const requestBody = recordAt(rawOperation, "requestBody")
	if (requestBody !== undefined) {
		if (isGet) {
			throw new Error(`${label}: MCP tools cannot send a request body with GET.`)
		}
		const schema = recordAt(recordAt(recordAt(requestBody, "content"), JSON_MEDIA_TYPE), "schema")
		if (schema === undefined) {
			throw new Error(`${label}: MCP tools send ${JSON_MEDIA_TYPE} request bodies.`)
		}
		properties["body"] = schema
		if (requestBody["required"] === true) {
			required.push("body")
		}
	}
	if (idempotencyHeader !== undefined) {
		properties["idempotency_key"] = idempotencyHeader.schema
		if (idempotencyHeader.required) {
			required.push("idempotency_key")
		}
	}

	validateNoSecrets(
		{ type: "object", properties, required, additionalProperties: false },
		components,
		label,
		new Set(),
	)

	const { query, body } = properties
	const queryFields = fieldTexts(query, components)
	const bodyFields = fieldTexts(body, components)
	return {
		name: exposure.name,
		title: method.summary,
		description: method.description || method.summary,
		method: toMcpHttpMethod(httpMethod, label),
		path: method.path,
		readOnly,
		...(query === undefined ? {} : { query: typeText(query, components) }),
		...(queryFields === "" ? {} : { queryFields }),
		...(body === undefined ? {} : { body: typeText(body, components) }),
		...(bodyFields === "" ? {} : { bodyFields }),
		...(idempotencyHeader === undefined
			? {}
			: {
					idempotencyKey: idempotencyHeader.required
						? ("required" as const)
						: ("optional" as const),
				}),
		idempotent: operation.retrySafety === "idempotent" || operation.requiresIdempotencyKey,
		...(readOnly || exposure.destructive === false ? {} : { destructive: true as const }),
	}
}

export const projectMcpTools = (
	forge: Forge,
	openApiJson: string,
): ReadonlyArray<GeneratedToolDescriptor> => {
	const document = parseDocument(openApiJson)
	const paths = recordAt(document, "paths") ?? {}
	const components = recordAt(recordAt(document, "components"), "schemas") ?? {}
	const tools: Array<GeneratedToolDescriptor> = []
	const names = new Set<string>()
	for (const operation of buildSurfaceCatalog(forge).operations) {
		const tool = projectOperation(operation, paths, components)
		if (tool === undefined) {
			continue
		}
		if (names.has(tool.name)) {
			throw new Error(`Duplicate MCP tool name ${JSON.stringify(tool.name)}.`)
		}
		names.add(tool.name)
		tools.push(tool)
	}
	return tools.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** The operations left out of MCP, for search to name when one of them is what a request asks for. */
const excludedOperations = (forge: Forge): ReadonlyArray<ExcludedOperation> =>
	buildSurfaceCatalog(forge)
		.operations.filter(({ method }) => method.extension(MCP_EXTENSION) === false)
		.map(({ groupPathCamel, methodName, httpMethod, method }) => ({
			name: `${groupPathCamel.join(".")}_${methodName}`,
			method: toMcpHttpMethod(httpMethod, method.path),
			path: method.path,
			title: method.summary,
			description: method.description || method.summary,
		}))
		.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

export const generateMcpFiles = (
	forge: Forge,
	openApiJson: string,
): ReadonlyArray<GeneratedFile> => {
	const tools = projectMcpTools(forge, openApiJson)
	const content = [
		"// Code generated by @cloudflare/forge. DO NOT EDIT.",
		"",
		'import type { GeneratedToolDescriptor } from "../GeneratedRuntime.ts"',
		"",
		`export const GENERATED_API_VERSION = ${JSON.stringify(forge.version)}`,
		"",
		`export const GENERATED_TOOLS: ReadonlyArray<GeneratedToolDescriptor> = ${JSON.stringify(tools, null, "\t")}`,
		"",
	].join("\n")
	const excluded = [
		"// Code generated by @cloudflare/forge. DO NOT EDIT.",
		"",
		'import type { ExcludedOperation } from "../GeneratedRuntime.ts"',
		"",
		`export const EXCLUDED_OPERATIONS: ReadonlyArray<ExcludedOperation> = ${JSON.stringify(excludedOperations(forge), null, "\t")}`,
		"",
	].join("\n")
	return [
		{ path: "Excluded.ts", content: excluded },
		{ path: "Tools.ts", content },
	]
}
