import { parseYamlMapping } from "@checkfu/authoring/yaml"
import { truncateText } from "@checkfu/sdk/Schemas"
import type { OpenApiPathItemSource } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as JsonPointer from "effect/JsonPointer"
import type * as JsonSchema from "effect/JsonSchema"
import * as Schema from "effect/Schema"
import {
	HTTP_METHODS,
	OpenApiImportError,
	isJsonArray,
	isJsonObject,
	isSchemaObject,
} from "@checkfu/harnesses/openapi"
import type { OpenApiLimits } from "@checkfu/harnesses/openapi"

export interface OpenApiDocument {
	readonly root: Schema.JsonObject
	readonly dialect: "3.0" | "3.1"
}

const DATA_KEYS: ReadonlySet<string> = new Set(["example", "examples", "default", "enum", "const"])
const NAME_MAP_KEYS: ReadonlySet<string> = new Set([
	"properties",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
	"$defs",
	"definitions",
	"headers",
])

const DATA = 1
const NAMES = 2
const SECTIONS = 4

const createsSchemaResource = (id: unknown): boolean =>
	typeof id === "string" && id !== "" && id !== "#"

const childFlags = (parent: number, key: string, depth: number): number => {
	if ((parent & DATA) !== 0) {
		return DATA
	}
	if ((parent & NAMES) !== 0) {
		return 0
	}
	if ((parent & SECTIONS) !== 0) {
		return NAMES
	}
	if (DATA_KEYS.has(key) || key.startsWith("x-")) {
		return DATA
	}
	if (NAME_MAP_KEYS.has(key)) {
		return NAMES
	}
	return key === "components" && depth === 0 ? SECTIONS : 0
}

export const walkKeywordObjects = (
	root: JsonSchema.JsonSchema,
	visit: (node: JsonSchema.JsonSchema, resource: JsonSchema.JsonSchema | undefined) => void,
	bounds: { readonly maxNodes: number; readonly maxDepth: number } = {
		maxNodes: Infinity,
		maxDepth: Infinity,
	},
): "ok" | "too_large" | "too_deep" => {
	const values: Array<JsonSchema.JsonSchema | ReadonlyArray<unknown>> = [root]
	const depths: Array<number> = [0]
	const flags: Array<number> = [0]
	const resources: Array<JsonSchema.JsonSchema | undefined> = [undefined]
	let nodes = 0
	for (let value = values.pop(); value !== undefined; value = values.pop()) {
		const depth = depths.pop() ?? 0
		const flag = flags.pop() ?? 0
		const parentResource = resources.pop()
		const schema = flag === 0 && isSchemaObject(value) ? value : undefined
		const resource =
			schema !== undefined && createsSchemaResource(schema["$id"]) ? schema : parentResource
		nodes += 1
		if (depth > bounds.maxDepth) {
			return "too_deep"
		}
		const array = Array.isArray(value)
		if (!array && schema !== undefined) {
			visit(schema, resource)
		}
		for (const [key, child] of Object.entries(value)) {
			if (Array.isArray(child) || isSchemaObject(child)) {
				values.push(child)
				depths.push(depth + 1)
				flags.push(array ? flag & DATA : childFlags(flag, key, depth))
				resources.push(resource)
			} else {
				nodes += 1
			}
		}
		if (nodes > bounds.maxNodes) {
			return "too_large"
		}
	}
	return "ok"
}

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const documentValue = (input: string, fragment: boolean): Schema.Json => {
	try {
		return decodeJson(input)
	} catch {
		const mapping = parseYamlMapping(input)
		if (!fragment && !Object.hasOwn(mapping, "openapi") && !Object.hasOwn(mapping, "swagger")) {
			throw new Error("A YAML API document needs a version field.")
		}
		return mapping
	}
}

const parse = (
	input: string | Schema.JsonObject,
	limits: OpenApiLimits,
	fragment: boolean,
): Effect.Effect<Schema.Json, OpenApiImportError> => {
	if (typeof input !== "string") {
		return Effect.succeed(input)
	}
	if (input.length > limits.maxDocumentLength) {
		return Effect.fail(
			new OpenApiImportError({
				reason: "too_large",
				message: `The document is longer than ${limits.maxDocumentLength} characters.`,
			}),
		)
	}
	return Effect.try({
		try: () => documentValue(input, fragment),
		catch: () =>
			new OpenApiImportError({
				reason: "not_json",
				message: "The document is not valid JSON or YAML.",
			}),
	})
}

const externalReference = (node: JsonSchema.JsonSchema): string | undefined => {
	const ref = node["$ref"]
	return typeof ref === "string" && !ref.startsWith("#") ? ref : undefined
}

const remoteReferenceError = (reference: string) =>
	new OpenApiImportError({
		reason: "remote_reference",
		message: `References to other documents are not followed: ${truncateText(reference, 200)}`,
	})

export const assertLocalReferences = (node: JsonSchema.JsonSchema): void => {
	walkKeywordObjects(node, (child) => {
		const reference = externalReference(child)
		if (reference !== undefined) {
			throw remoteReferenceError(reference)
		}
	})
}

const checkDocument = (
	root: Schema.JsonObject,
	limits: OpenApiLimits,
	requireLocalReferences: boolean,
): Effect.Effect<void, OpenApiImportError> =>
	Effect.gen(function* () {
		let remote: string | undefined
		const walked = walkKeywordObjects(
			root,
			(node) => {
				if (requireLocalReferences) {
					remote ??= externalReference(node)
				}
			},
			limits,
		)
		if (walked !== "ok") {
			return yield* new OpenApiImportError({
				reason: walked,
				message:
					walked === "too_deep"
						? `The document nests deeper than ${limits.maxDepth} levels.`
						: `The document holds more than ${limits.maxNodes} values.`,
			})
		}
		if (remote !== undefined) {
			return yield* remoteReferenceError(remote)
		}
	})

export const loadDocument = (
	input: string | Schema.JsonObject,
	limits: OpenApiLimits,
	explicitSelection: boolean,
	pathItem?: OpenApiPathItemSource,
): Effect.Effect<OpenApiDocument, OpenApiImportError> =>
	Effect.gen(function* () {
		const source = yield* parse(input, limits, pathItem !== undefined)
		if (!isJsonObject(source)) {
			return yield* new OpenApiImportError({
				reason: "invalid_document",
				message: "The document is not a JSON object.",
			})
		}
		const swagger = source["openapi"] === undefined && source["swagger"] === "2.0"
		let root = source
		if (pathItem !== undefined) {
			if (
				Object.hasOwn(source, "openapi") ||
				Object.hasOwn(source, "swagger") ||
				!HTTP_METHODS.some((method) => isJsonObject(source[method]))
			) {
				return yield* new OpenApiImportError({
					reason: "invalid_document",
					message: "The document is not a standalone OpenAPI Path Item with an operation.",
				})
			}
			root = { openapi: pathItem.openapi, paths: { [pathItem.path]: source } }
		}
		if (swagger) {
			// Check the source before conversion and enforce the same bounds on its output.
			yield* checkDocument(source, limits, true)
			root = yield* Effect.tryPromise({
				try: async () => {
					const { upgradeFromTwoToThree } = await import("@scalar/openapi-upgrader/2.0-to-3.0")
					const converted: unknown = upgradeFromTwoToThree(structuredClone(source))
					if (!Schema.is(Schema.JsonObject)(converted)) {
						throw new Error("Invalid Swagger conversion result.")
					}
					return converted
				},
				catch: () =>
					new OpenApiImportError({
						reason: "invalid_document",
						message: "The Swagger document could not be converted to OpenAPI.",
					}),
			})
		}
		const version = root["openapi"]
		const dialect =
			typeof version !== "string"
				? undefined
				: /^3\.0\.\d+/u.test(version)
					? ("3.0" as const)
					: /^3\.1\.\d+/u.test(version)
						? ("3.1" as const)
						: undefined
		if (dialect === undefined) {
			return yield* new OpenApiImportError({
				reason: "unsupported_version",
				message: "Only Swagger 2.0 and OpenAPI 3.0 and 3.1 documents are supported.",
			})
		}
		yield* checkDocument(root, limits, swagger || !explicitSelection)
		return { root, dialect }
	})

export const resolvePointer = (
	root: Schema.JsonObject,
	ref: string,
	requireDocumentBase = false,
): Schema.Json | undefined => {
	const tokens = JsonPointer.parseUriFragment(ref)
	if (tokens === undefined) {
		return undefined
	}
	let current: Schema.Json | undefined = root
	for (const token of tokens) {
		if (requireDocumentBase && isJsonObject(current) && createsSchemaResource(current["$id"])) {
			return undefined
		}
		if (isJsonArray(current) && /^(?:0|[1-9][0-9]*)$/u.test(token)) {
			current = current[Number(token)]
		} else if (isJsonObject(current) && Object.hasOwn(current, token)) {
			current = current[token]
		} else {
			return undefined
		}
	}
	if (requireDocumentBase && isJsonObject(current) && createsSchemaResource(current["$id"])) {
		return undefined
	}
	return current
}

const MAX_REFERENCE_HOPS = 8

export const dereference = (
	root: Schema.JsonObject,
	value: Schema.Json | undefined,
	visit?: (node: Schema.JsonObject) => void,
): Schema.JsonObject | undefined => {
	let current = value
	for (let hops = 0; hops <= MAX_REFERENCE_HOPS; hops += 1) {
		if (!isJsonObject(current)) {
			return undefined
		}
		visit?.(current)
		const ref = current["$ref"]
		if (typeof ref !== "string") {
			return current
		}
		current = resolvePointer(root, ref)
	}
	return undefined
}
