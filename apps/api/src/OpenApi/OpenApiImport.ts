import { MIMEType } from "node:util"
import { inputEnvelope } from "@checkfu/authoring/openapi"
import { OpenApiBaseUrl } from "@checkfu/sdk/Schemas"
import type { OpenApiOperation, OpenApiParameter, OpenApiSelection } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type * as JsonSchema from "effect/JsonSchema"
import * as Schema from "effect/Schema"
import { assertLocalReferences, dereference, loadDocument } from "./OpenApiDocument.ts"
import { operationProblem } from "./OpenApiEnvelope.ts"
import { makeSchemaBundler, truncate } from "./OpenApiSchemas.ts"
import type { ConvertedSchema, SchemaUse } from "./OpenApiSchemas.ts"
import {
	CREDENTIAL_HEADERS,
	DEFAULT_OPENAPI_LIMITS,
	HEADER_NAME,
	HTTP_METHODS,
	MAX_TOOL_NAME_LENGTH,
	OpenApiImportError,
	TRANSPORT_HEADERS,
	hasSingleMediaType,
	isJsonArray,
	isJsonObject,
	isSchemaObject,
	openApiBasePath,
	publicDocumentHost,
} from "@checkfu/pi/openapi"
import type { OpenApiImported, OpenApiImportOptions, OpenApiLimits } from "@checkfu/pi/openapi"

type HttpMethod = (typeof HTTP_METHODS)[number]
type ParameterStyle = OpenApiParameter["style"]

interface Parameter {
	readonly spec: OpenApiParameter
	readonly schema: Schema.Json | undefined
	readonly description: string | undefined
}

interface Body {
	readonly contentType: string
	readonly required: boolean
	readonly schema: Schema.Json | undefined
}

interface Skip {
	readonly skip: string
}

interface Shape {
	readonly parameters: ReadonlyArray<Parameter>
	readonly body: Body | undefined
}

const isSchemaJson = Schema.is(Schema.JsonObject)
const isOpenApiImportError = Schema.is(OpenApiImportError)
const isBaseUrl = Schema.is(OpenApiBaseUrl)

const jsonObjectOr = (value: unknown, fallback: Schema.JsonObject): Schema.JsonObject =>
	isSchemaJson(value) ? value : fallback

const unresolvedInputReference = (
	input: Schema.Json | undefined,
	resolved: Schema.JsonObject | undefined,
	matches: (value: Schema.JsonObject) => boolean,
): boolean =>
	isJsonObject(input) &&
	Object.hasOwn(input, "$ref") &&
	(resolved === undefined || Object.hasOwn(resolved, "$ref") || !matches(resolved))

const isParameterObject = (value: Schema.JsonObject): boolean => {
	const { in: location, name } = value
	return (
		typeof name === "string" &&
		name.length > 0 &&
		(location === "path" || location === "query" || location === "header" || location === "cookie")
	)
}

const isRequestBodyObject = (value: Schema.JsonObject): boolean => isJsonObject(value["content"])

const MAX_SKIPPED = 100
const JSON_MEDIA_TYPE = /^application\/(?:[\w.-]+\+)?json$/iu

const defaultEncoding = new TextDecoder().encoding
const JSON_REQUEST_ESSENCE = /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.+-]{0,121}\+json)$/iu

const MAX_REQUEST_MEDIA_LENGTH = 256

const jsonRequestMedia = (key: string): MIMEType | undefined => {
	if (key.length > MAX_REQUEST_MEDIA_LENGTH || !hasSingleMediaType(key)) {
		return undefined
	}
	try {
		const media = new MIMEType(key)
		const charset = media.params.get("charset")
		if (
			JSON_REQUEST_ESSENCE.test(media.essence) &&
			(charset === null || new TextDecoder(charset).encoding === defaultEncoding)
		) {
			return media
		}
	} catch {
		return undefined
	}
	return undefined
}

const text = (value: Schema.Json | undefined): string | undefined =>
	typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined

const implicitServerUrl = (server: Schema.Json): string | undefined => {
	const url = isJsonObject(server) ? text(server["url"]) : undefined
	return url !== undefined && !url.includes("{") && isBaseUrl(url) && publicDocumentHost(url)
		? url
		: undefined
}

const firstImplicitServer = (servers: Schema.Json | undefined): string | undefined => {
	for (const server of isJsonArray(servers) ? servers : []) {
		const url = implicitServerUrl(server)
		if (url !== undefined) {
			return url
		}
	}
	return undefined
}

const identifier = (value: string): string =>
	value.replaceAll(/[^A-Za-z0-9]+/gu, "_").replaceAll(/^_+|_+$/gu, "")

const fnv1a = (value: string): string => {
	let hash = 0x81_1c_9d_c5
	for (let index = 0; index < value.length; index += 1) {
		hash = Math.imul(hash ^ value.charCodeAt(index), 0x01_00_01_93)
	}
	return (hash >>> 0).toString(16).padStart(8, "0")
}

const nameOperations = (
	entries: ReadonlyArray<{
		readonly method: string
		readonly path: string
		readonly operationId: Schema.Json | undefined
	}>,
): Array<string> => {
	const taken = new Set<string>()
	return entries.map(({ method, path, operationId }) => {
		const fromId = typeof operationId === "string" ? identifier(operationId) : ""
		const chosen = /[A-Za-z]/u.test(fromId) ? fromId : identifier(`${method}_${path}`)
		const base = /^[0-9]/u.test(chosen) ? `_${chosen}` : chosen
		const hash = fnv1a(`${method} ${path}`)
		let name =
			base.length <= MAX_TOOL_NAME_LENGTH && !taken.has(base)
				? base
				: `${base.slice(0, MAX_TOOL_NAME_LENGTH - 9)}_${hash}`
		for (let attempt = 2; taken.has(name); attempt += 1) {
			const suffix = `_${hash}_${attempt}`
			name = `${base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`
		}
		taken.add(name)
		return name
	})
}

const jsonMedia = (content: Schema.Json | undefined) => {
	if (!isJsonObject(content)) {
		return undefined
	}
	const types = Object.keys(content)
		.map((key) => ({ key, type: (key.split(";")[0] ?? "").trim().toLowerCase() }))
		.filter(({ type }) => JSON_MEDIA_TYPE.test(type))
	const chosen = types.find(({ type }) => type === "application/json") ?? types[0]
	if (chosen === undefined) {
		return undefined
	}
	const media = content[chosen.key]
	return { contentType: chosen.type, schema: isJsonObject(media) ? media["schema"] : undefined }
}

const jsonBodyMedia = (content: Schema.Json | undefined) => {
	if (!isJsonObject(content)) {
		return undefined
	}
	let first: { readonly contentType: string; readonly schema: Schema.Json | undefined } | undefined
	for (const [key, value] of Object.entries(content)) {
		const media = jsonRequestMedia(key)
		if (media === undefined) {
			continue
		}
		const contentType = media.toString()
		if (contentType.length > MAX_REQUEST_MEDIA_LENGTH) {
			continue
		}
		const candidate = { contentType, schema: isJsonObject(value) ? value["schema"] : undefined }
		if (media.essence === "application/json") {
			return candidate
		}
		first ??= candidate
	}
	return first
}

const declaresJsonBody = (content: Schema.Json | undefined): boolean =>
	isJsonObject(content) &&
	Object.keys(content).some((key) => JSON_REQUEST_ESSENCE.test((key.split(";")[0] ?? "").trim()))

const parameterStyle = (
	location: OpenApiParameter["in"],
	style: Schema.Json | undefined,
): ParameterStyle | undefined => {
	if (style === undefined) {
		return location === "query" ? "form" : "simple"
	}
	if (location === "query") {
		return style === "form" ||
			style === "spaceDelimited" ||
			style === "pipeDelimited" ||
			style === "deepObject"
			? style
			: undefined
	}
	return style === "simple" ? "simple" : undefined
}

const selects = (selection: OpenApiSelection, name: string, tags: ReadonlyArray<string>) =>
	(selection.operations?.includes(name) ?? false) ||
	(selection.tags?.some((tag) => tags.includes(tag)) ?? false)

const MAX_SECURITY_EXCERPT_LENGTH = 64 * 1024
const MAX_DECLARED_FLAGS = 8

// The parts of the document that describe sign-in, with the toolset's base_url as its one server.
const securityExcerpt = (
	root: Schema.JsonObject,
	base_url: string,
): Schema.JsonObject | undefined => {
	const base = new URL(base_url)
	const info = isJsonObject(root["info"]) ? { title: root["info"]["title"] ?? null } : {}
	const components = isJsonObject(root["components"]) ? root["components"] : {}
	const excerpt: Schema.JsonObject =
		root["swagger"] === "2.0"
			? {
					swagger: "2.0",
					info,
					host: base.host,
					basePath: base.pathname,
					schemes: ["https"],
					securityDefinitions: root["securityDefinitions"] ?? {},
				}
			: {
					openapi: root["openapi"] ?? null,
					info,
					servers: [{ url: base_url }],
					components: { securitySchemes: components["securitySchemes"] ?? {} },
				}
	return JSON.stringify(excerpt).length > MAX_SECURITY_EXCERPT_LENGTH ? undefined : excerpt
}

export const importOpenApi = (
	input: string | Schema.JsonObject,
	include?: OpenApiSelection,
	options: OpenApiImportOptions & Partial<OpenApiLimits> = {},
): Effect.Effect<OpenApiImported, OpenApiImportError> =>
	Effect.gen(function* () {
		const { base_url: explicitBase, ...overrides } = options
		const limits = { ...DEFAULT_OPENAPI_LIMITS, ...overrides }
		const explicitSelection =
			(include?.operations?.length ?? 0) > 0 || (include?.tags?.length ?? 0) > 0
		const document = yield* loadDocument(input, limits, explicitSelection, include?.path_item)
		const { root } = document
		const bundler = makeSchemaBundler(document, limits)
		const base_url = explicitBase ?? firstImplicitServer(root["servers"])
		const implicitBase =
			base_url === undefined || explicitBase !== undefined ? undefined : new URL(base_url)
		const basePath = implicitBase === undefined ? undefined : openApiBasePath(implicitBase)
		const compatibleServers = new WeakMap<Schema.JsonArray, boolean>()
		const matchesBase = (servers: Schema.Json) => {
			if (implicitBase === undefined || !isJsonArray(servers)) {
				return false
			}
			const cached = compatibleServers.get(servers)
			if (cached !== undefined) {
				return cached
			}
			const matches = servers.some((server) => {
				const address = implicitServerUrl(server)
				if (address === undefined) {
					return false
				}
				const url = new URL(address)
				return url.origin === implicitBase.origin && openApiBasePath(url) === basePath
			})
			compatibleServers.set(servers, matches)
			return matches
		}

		const components = isJsonObject(root["components"]) ? root["components"] : {}
		const schemes = isJsonObject(components["securitySchemes"]) ? components["securitySchemes"] : {}
		const credentialHeaders = new Set(CREDENTIAL_HEADERS)
		const credentialQueries = new Set<string>()
		for (const raw of Object.values(schemes)) {
			const scheme = dereference(root, raw)
			const name = text(scheme?.["name"])
			if (scheme?.["type"] === "apiKey" && name !== undefined) {
				if (scheme["in"] === "header") {
					credentialHeaders.add(name.toLowerCase())
				} else if (scheme["in"] === "query") {
					credentialQueries.add(name)
				}
			}
		}

		const readParameters = (
			pathItem: Schema.JsonObject,
			operation: Schema.JsonObject,
			pathTemplate: string,
		): ReadonlyArray<Parameter> | Skip => {
			const declared = new Map<string, Schema.JsonObject>()
			for (const list of [pathItem["parameters"], operation["parameters"]]) {
				const headerNames = new Set<string>()
				for (const raw of isJsonArray(list) ? list : []) {
					const parameter = dereference(root, raw)
					if (unresolvedInputReference(raw, parameter, isParameterObject)) {
						return { skip: "A parameter reference could not be resolved." }
					}
					const location = parameter?.["in"]
					if (parameter === undefined || typeof location !== "string") {
						continue
					}
					let keyName = parameter["name"]
					if (location === "header") {
						if (typeof keyName !== "string") {
							continue
						}
						const fieldName = keyName.toLowerCase()
						if (credentialHeaders.has(fieldName) || TRANSPORT_HEADERS.has(fieldName)) {
							continue
						}
						if (keyName.length <= 256 && HEADER_NAME.test(keyName)) {
							if (headerNames.has(fieldName)) {
								return { skip: `The header parameter "${fieldName}" is declared more than once.` }
							}
							headerNames.add(fieldName)
							keyName = fieldName
						}
					}
					declared.set(`${location}:${String(keyName)}`, parameter)
				}
			}
			const variables = new Set(
				[...pathTemplate.matchAll(/\{([^{}]*)\}/gu)].map((match) => match[1] ?? ""),
			)
			const parameters: Array<Parameter> = []
			for (const parameter of declared.values()) {
				const location = parameter["in"]
				const name = parameter["name"]
				if (location === "cookie" && parameter["required"] === true) {
					const label =
						typeof name === "string" && name.length <= 256 && HEADER_NAME.test(name)
							? ` "${name}"`
							: ""
					return { skip: `The required cookie parameter${label} is not supported.` }
				}
				if (
					typeof name !== "string" ||
					name.length === 0 ||
					name.length > 256 ||
					(location !== "path" && location !== "query" && location !== "header") ||
					(location === "path" && !variables.has(name))
				) {
					continue
				}
				if (location === "query" && credentialQueries.has(name)) {
					continue
				}
				const required = location === "path" || parameter["required"] === true
				if (location === "query" && include?.omit_query_parameters?.includes(name)) {
					if (required) {
						return { skip: `The required query parameter "${name}" cannot be omitted.` }
					}
					continue
				}
				const media = jsonMedia(parameter["content"])
				const style =
					parameter["schema"] === undefined && media !== undefined
						? "json"
						: parameterStyle(location, parameter["style"])
				if (
					style === undefined ||
					(parameter["schema"] === undefined && media === undefined) ||
					(location === "header" && !HEADER_NAME.test(name))
				) {
					if (required) {
						return {
							skip: `The ${location} parameter "${name}" is sent in a way that is not supported.`,
						}
					}
					continue
				}
				parameters.push({
					spec: {
						name,
						in: location,
						required,
						style,
						explode:
							typeof parameter["explode"] === "boolean" ? parameter["explode"] : style === "form",
					},
					schema: parameter["schema"] ?? media?.schema,
					description: text(parameter["description"]),
				})
				if (location === "path") {
					variables.delete(name)
				}
			}
			for (const name of variables) {
				parameters.push({
					spec: { name, in: "path", required: true, style: "simple", explode: false },
					schema: { type: "string" },
					description: undefined,
				})
			}
			return parameters.length > 64
				? { skip: "The operation has more than 64 parameters." }
				: parameters
		}

		const readShape = (
			path: string,
			pathItem: Schema.JsonObject,
			operation: Schema.JsonObject,
		): Shape | Skip => {
			if (!path.startsWith("/") || /[?#]/u.test(path) || path.length > 2048) {
				return { skip: "The path is not a plain path template." }
			}
			const parameters = readParameters(pathItem, operation, path)
			if ("skip" in parameters) {
				return parameters
			}
			const requestBody = operation["requestBody"]
			const body = dereference(root, requestBody)
			if (unresolvedInputReference(requestBody, body, isRequestBodyObject)) {
				return { skip: "The request body reference could not be resolved." }
			}
			const media = jsonBodyMedia(body?.["content"])
			const required = body?.["required"] === true
			if (body !== undefined && media === undefined && required) {
				return {
					skip: declaresJsonBody(body["content"])
						? "The request body has no supported JSON media type."
						: "The request body is not JSON.",
				}
			}
			return {
				parameters,
				body:
					media === undefined
						? undefined
						: { contentType: media.contentType, required, schema: media.schema },
			}
		}

		const found: Array<{
			readonly method: HttpMethod
			readonly path: string
			readonly pathItem: Schema.JsonObject
			readonly pathServers: ReadonlyArray<Schema.Json>
			readonly operation: Schema.JsonObject
		}> = []
		for (const [path, rawItem] of Object.entries(
			isJsonObject(root["paths"]) ? root["paths"] : {},
		)) {
			const pathServers: Array<Schema.Json> = []
			const pathItem = dereference(root, rawItem, (node) => {
				const servers = node["servers"]
				if (servers !== undefined) {
					pathServers.push(servers)
				}
			})
			if (pathItem === undefined) {
				continue
			}
			for (const method of HTTP_METHODS) {
				const operation = pathItem[method]
				if (isJsonObject(operation)) {
					found.push({ method, path, pathItem, pathServers, operation })
				}
			}
		}
		const names = nameOperations(
			found.map(({ method, path, operation }) => ({
				method,
				path,
				operationId: operation["operationId"],
			})),
		)

		type AccountFor = (schema: JsonSchema.JsonSchema) => void

		const bundle = (
			schema: JsonSchema.JsonSchema,
			roots: ReadonlyArray<ConvertedSchema>,
			accountFor: AccountFor,
			use: SchemaUse,
		): JsonSchema.JsonSchema => {
			const definitions = bundler.definitions(roots)
			const bundled = definitions === undefined ? schema : { ...schema, $defs: definitions }
			const projected = bundler.project(bundled, use)
			const kept = projected["$defs"]
			if (isSchemaObject(kept)) {
				for (const [name, definition] of Object.entries(kept)) {
					accountFor({ [name]: definition })
				}
			}
			return projected
		}

		const outputSchema = (responses: Schema.Json | undefined, accountFor: AccountFor) => {
			const schemas = Object.entries(isJsonObject(responses) ? responses : {}).flatMap(
				([status, raw]) => {
					const media = /^2(?:\d\d|XX)$/iu.test(status)
						? jsonMedia(dereference(root, raw, assertLocalReferences)?.["content"])
						: undefined
					return media?.schema === undefined ? [] : [media.schema]
				},
			)
			if (schemas.length !== 1) {
				return undefined
			}
			const converted = bundler.convert(schemas[0])
			accountFor(converted.schema)
			return bundle(converted.schema, [converted], accountFor, "response")
		}

		const inputSchema = (
			{ parameters, body }: Shape,
			accountFor: AccountFor,
		): JsonSchema.JsonSchema => {
			const roots: Array<ConvertedSchema> = []
			const groups = new Map<
				string,
				{ properties: Array<[string, JsonSchema.JsonSchema]>; required: Array<string> }
			>()
			for (const { spec, schema, description } of parameters) {
				const converted = bundler.convert(schema)
				roots.push(converted)
				const key = spec.in === "header" ? "headers" : spec.in
				const group = groups.get(key) ?? { properties: [], required: [] }
				groups.set(key, group)
				const property =
					description === undefined || converted.schema["description"] !== undefined
						? converted.schema
						: {
								...converted.schema,
								description: truncate(description, limits.maxSchemaDescriptionLength),
							}
				accountFor({ [spec.name]: property })
				group.properties.push([spec.name, property])
				if (spec.required) {
					group.required.push(spec.name)
				}
			}
			const properties: Array<[string, JsonSchema.JsonSchema]> = []
			const required: Array<string> = []
			for (const key of ["path", "query", "headers"]) {
				const group = groups.get(key)
				if (group === undefined) {
					continue
				}
				properties.push([
					key,
					{
						type: "object",
						properties: Object.fromEntries(group.properties),
						...(group.required.length === 0 ? {} : { required: group.required }),
						additionalProperties: false,
					},
				])
				if (group.required.length > 0) {
					required.push(key)
				}
			}
			if (body !== undefined) {
				const converted = bundler.convert(body.schema)
				accountFor(converted.schema)
				roots.push(converted)
				properties.push(["body", converted.schema])
				if (body.required) {
					required.push("body")
				}
			}
			return bundle(
				{
					type: "object",
					properties: Object.fromEntries(properties),
					...(required.length === 0 ? {} : { required }),
					additionalProperties: false,
				},
				roots,
				accountFor,
				"request",
			)
		}

		const tooLarge = () =>
			new OpenApiImportError({
				reason: "compiled_too_large",
				message: `The compiled tools exceed ${limits.maxCompiledLength} characters of JSON. Choose fewer operations with include or simplify their schemas.`,
			})
		let used = 2
		const operations: Array<OpenApiOperation> = []
		const skipped: Array<OpenApiImported["skipped"][number]> = []
		const declared: Record<string, Record<string, boolean>> = {}
		const skip = (method: HttpMethod, path: string, reason: string) => {
			if (skipped.length < MAX_SKIPPED) {
				skipped.push({ method, path: truncate(path, 200), reason })
			}
		}
		for (const [index, { method, path, pathItem, pathServers, operation }] of found.entries()) {
			const name = names[index] ?? ""
			const tags = (isJsonArray(operation["tags"]) ? operation["tags"] : []).filter(
				(tag) => typeof tag === "string",
			)
			if (include !== undefined && !selects(include, name, tags)) {
				continue
			}
			const servers = operation["servers"]
			// A referenced path can declare servers at several points. Require agreement on the pinned base.
			if (
				explicitBase === undefined &&
				!(servers === undefined ? pathServers.every(matchesBase) : matchesBase(servers))
			) {
				skip(
					method,
					path,
					"The declared servers do not match the toolset's base_url. Supply an explicit base_url for this operation group.",
				)
				continue
			}
			const shape = readShape(path, pathItem, operation)
			if ("skip" in shape) {
				skip(method, path, shape.skip)
				continue
			}
			const summary = text(operation["summary"])
			const description = text(operation["description"])
			const compiled = yield* Effect.try({
				try: () => {
					let parts = 2
					const accountFor: AccountFor = (part) => {
						// Count the contents of small wrapper objects within the eventual schema.
						parts += JSON.stringify(part).length - 2
						if (parts > limits.maxCompiledLength) {
							throw tooLarge()
						}
					}
					const output =
						include?.response_schemas === false
							? undefined
							: outputSchema(operation["responses"], accountFor)
					const compiled: OpenApiOperation = {
						name,
						description: truncate(
							[summary, description === summary ? undefined : description]
								.filter((part) => part !== undefined)
								.join("\n\n") || `${method.toUpperCase()} ${path}`,
							limits.maxDescriptionLength,
						),
						method,
						path,
						parameters: shape.parameters.map(({ spec }) => spec),
						...(shape.body === undefined
							? {}
							: { body: { content_type: shape.body.contentType, required: shape.body.required } }),
						input_schema: jsonObjectOr(inputSchema(shape, accountFor), { type: "object" }),
						...(output === undefined || !isSchemaJson(output) ? {} : { output_schema: output }),
					}
					const problem = operationProblem(compiled)
					if (problem !== undefined) {
						return { skip: problem }
					}
					const normalized = { ...compiled, input_schema: inputEnvelope(compiled) }
					return { operation: normalized, length: JSON.stringify(normalized).length }
				},
				catch: (cause) =>
					isOpenApiImportError(cause)
						? cause
						: new OpenApiImportError({
								reason: "invalid_document",
								message: "An operation could not be compiled.",
							}),
			})
			if ("skip" in compiled) {
				skip(method, path, compiled.skip)
				continue
			}
			if (operations.length >= limits.maxOperations) {
				return yield* new OpenApiImportError({
					reason: "too_many_operations",
					message: `The document has more than ${limits.maxOperations} usable operations. Choose some with include.`,
				})
			}
			used += compiled.length + (operations.length === 0 ? 0 : 1)
			if (used > limits.maxCompiledLength) {
				return yield* tooLarge()
			}
			operations.push(compiled.operation)
			const flags = Object.entries(operation)
				.filter(
					(entry): entry is [string, boolean] =>
						entry[0].startsWith("x-") && entry[0].length <= 64 && typeof entry[1] === "boolean",
				)
				.slice(0, MAX_DECLARED_FLAGS)
			if (flags.length > 0) {
				declared[name] = Object.fromEntries(flags)
			}
		}

		const security = base_url === undefined ? undefined : securityExcerpt(root, base_url)
		return {
			...(base_url === undefined ? {} : { base_url }),
			...(security === undefined ? {} : { security }),
			...(Object.keys(declared).length === 0 ? {} : { declared }),
			operations,
			skipped,
		}
	})
