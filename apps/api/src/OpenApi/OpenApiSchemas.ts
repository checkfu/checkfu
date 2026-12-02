import { truncateText } from "@checkfu/domain/Session/TextBounds"
import * as JsonPointer from "effect/JsonPointer"
import * as JsonSchema from "effect/JsonSchema"
import * as Schema from "effect/Schema"
import { schemaFault } from "../Pi/PiSchemaFault.ts"
import { resolvePointer, walkKeywordObjects } from "./OpenApiDocument.ts"
import type { OpenApiDocument } from "./OpenApiDocument.ts"
import { OpenApiImportError, isJsonArray, isJsonObject, isSchemaObject } from "./OpenApiTypes.ts"
import type { OpenApiLimits } from "./OpenApiTypes.ts"

export interface ConvertedSchema {
	readonly schema: JsonSchema.JsonSchema
	readonly references: ReadonlyArray<string>
	readonly local: ReadonlyArray<readonly [string, ConvertedSchema]>
}

interface SchemaBundler {
	readonly convert: (raw: Schema.Json | undefined) => ConvertedSchema
	readonly definitions: (
		roots: ReadonlyArray<ConvertedSchema>,
		accountFor: (schema: JsonSchema.JsonSchema) => void,
	) => JsonSchema.Definitions | undefined
}

export const truncate = (text: string, max: number): string =>
	text.length <= max ? text : `${truncateText(text, Math.max(0, max - 1))}…`

const plain = (schema: JsonSchema.JsonSchema): ConvertedSchema => ({
	schema,
	references: [],
	local: [],
})

const unresolved = { description: "A reference that could not be resolved was left out." }

const referenceOf = (name: string) => ({ $ref: `#/$defs/${name}` })
const isJsonEnvelope = Schema.is(Schema.JsonObject)
const schemaCompiles = (candidate: JsonSchema.JsonSchema) =>
	isJsonEnvelope(candidate) && schemaFault(candidate) === null

const unsafeAliases = (
	definitions: ReadonlyMap<string, JsonSchema.JsonSchema>,
	aliases: ReadonlyMap<string, Schema.Json>,
): ReadonlySet<string> => {
	const generated = [...definitions].filter(([name]) => aliases.has(name))
	const rejected = new Set<string>()
	if (generated.length === 0) {
		return rejected
	}
	const root = { $defs: Object.fromEntries(definitions) }
	if (!isJsonEnvelope(root)) {
		return new Set(generated.map(([name]) => name))
	}
	const outsideDocumentBase = new WeakSet<JsonSchema.JsonSchema>()
	walkKeywordObjects(root, (node, resource) => {
		// The copied target must use the document base. Registered IDs, anchors
		// and dynamic references have their own resolution rules.
		if (
			resource !== undefined ||
			typeof node["$anchor"] === "string" ||
			typeof node["$dynamicAnchor"] === "string" ||
			typeof node["$dynamicRef"] === "string"
		) {
			outsideDocumentBase.add(node)
		}
	})
	const safe = new WeakMap<JsonSchema.JsonSchema, boolean>()
	const referencesAtSameValue = (schema: JsonSchema.JsonSchema) => {
		const next: Array<JsonSchema.JsonSchema> = []
		const enqueue = (value: unknown) => {
			if (isSchemaObject(value)) {
				next.push(value)
			}
		}
		const ref = schema["$ref"]
		const target = typeof ref === "string" ? resolvePointer(root, ref) : undefined
		enqueue(target)
		for (const key of ["if", "then", "else", "not"]) {
			enqueue(schema[key])
		}
		for (const key of ["allOf", "anyOf", "oneOf"]) {
			const branches = schema[key]
			if (Array.isArray(branches)) {
				branches.forEach(enqueue)
			}
		}
		for (const key of ["dependentSchemas", "dependencies"]) {
			const dependent = schema[key]
			if (isSchemaObject(dependent)) {
				Object.values(dependent).forEach(enqueue)
			}
		}
		return {
			schema,
			resolved:
				!outsideDocumentBase.has(schema) &&
				(typeof ref !== "string" || isSchemaObject(target) || typeof target === "boolean"),
			pending: next.values(),
		}
	}
	// References and logical keywords can revisit the same value indefinitely.
	// Properties and items validate a child of the value and allow recursion.
	const isSafe = (schema: JsonSchema.JsonSchema) => {
		const cached = safe.get(schema)
		if (cached !== undefined) {
			return cached
		}
		const parents = new Set([schema])
		const stack = [referencesAtSameValue(schema)]
		for (let current = stack.at(-1); current !== undefined; current = stack.at(-1)) {
			const child = current.pending.next()
			if (
				!current.resolved ||
				(!child.done && (safe.get(child.value) === false || parents.has(child.value)))
			) {
				for (const parent of parents) {
					safe.set(parent, false)
				}
				return false
			}
			if (child.done) {
				safe.set(current.schema, true)
				parents.delete(current.schema)
				stack.pop()
			} else if (!safe.has(child.value)) {
				parents.add(child.value)
				stack.push(referencesAtSameValue(child.value))
			}
		}
		return true
	}
	for (const [name, schema] of generated) {
		const reachable = new Set([schema])
		const visited = new WeakSet<JsonSchema.JsonSchema>()
		for (const target of reachable) {
			if (visited.has(target) || rejected.has(name)) {
				continue
			}
			walkKeywordObjects(target, (node) => {
				visited.add(node)
				if (rejected.has(name)) {
					return
				}
				if (!isSafe(node)) {
					rejected.add(name)
					return
				}
				const ref = node["$ref"]
				const next = typeof ref === "string" ? resolvePointer(root, ref) : undefined
				if (isSchemaObject(next)) {
					reachable.add(next)
				}
			})
		}
	}
	return rejected
}

export const makeSchemaBundler = (
	document: OpenApiDocument,
	limits: OpenApiLimits,
): SchemaBundler => {
	const components = document.root["components"]
	const schemas =
		isJsonObject(components) && isJsonObject(components["schemas"]) ? components["schemas"] : {}
	const converted = new Map<string, ConvertedSchema | undefined>()

	const names = new Set(Object.keys(schemas))
	const nodes: Array<Schema.Json> = [document.root]
	while (nodes.length > 0) {
		const node = nodes.pop()
		if (isJsonArray(node)) {
			for (const child of node) {
				nodes.push(child)
			}
		} else if (isJsonObject(node)) {
			// An unresolved authored reference must never acquire a generated definition.
			for (const key of ["$ref", "$dynamicRef"]) {
				const ref = node[key]
				if (typeof ref !== "string") {
					continue
				}
				const fragment = ref.indexOf("#")
				if (fragment === -1) {
					continue
				}
				const tokens = JsonPointer.parseUriFragment(ref.slice(fragment))
				const name =
					tokens?.[0] === "$defs"
						? tokens[1]
						: tokens?.[0] === "components" && tokens[1] === "schemas"
							? tokens[2]
							: undefined
				if (name !== undefined) {
					names.add(name)
				}
			}
			for (const key of ["$defs", "definitions"]) {
				const definitions = node[key]
				if (isJsonObject(definitions)) {
					for (const name of Object.keys(definitions)) {
						names.add(name)
					}
				}
			}
			for (const child of Object.values(node)) {
				nodes.push(child)
			}
		}
	}
	const embedded = new WeakSet<JsonSchema.JsonSchema>()
	walkKeywordObjects(document.root, (node, resource) => {
		if (resource !== undefined) {
			embedded.add(node)
		}
	})
	const aliasByPointer = new Map<string, string>()
	const sourceByAlias = new Map<string, Schema.Json>()
	let nextAlias = 1
	const aliasOf = (ref: string): string | undefined => {
		const tokens = JsonPointer.parseUriFragment(ref)
		// Only child schema pointers can be moved into the output definitions.
		if (tokens === undefined || tokens.length === 0) {
			return undefined
		}
		const pointer = JSON.stringify(tokens)
		const existing = aliasByPointer.get(pointer)
		if (existing !== undefined) {
			return existing
		}
		const target = resolvePointer(document.root, ref, true)
		if (typeof target !== "boolean" && !isJsonObject(target)) {
			return undefined
		}

		let name: string
		do {
			name = `openapi-pointer-${nextAlias++}`
		} while (names.has(name))
		names.add(name)
		aliasByPointer.set(pointer, name)
		sourceByAlias.set(name, target)
		return name
	}

	const finish = (schema: JsonSchema.JsonSchema, originalBase: boolean): Array<string> => {
		const references = new Set<string>()
		walkKeywordObjects(schema, (node, resource) => {
			if (node["$id"] === "" || node["$id"] === "#") {
				Reflect.deleteProperty(node, "$id")
			}
			const ref = node["$ref"]
			if (typeof ref === "string") {
				const tokens = JsonPointer.parseUriFragment(ref)
				const name = tokens?.[0] === "$defs" ? tokens[1] : undefined
				const missingComponentChild =
					name !== undefined &&
					tokens !== undefined &&
					tokens.length > 2 &&
					Object.hasOwn(schemas, name) &&
					resolvePointer(
						document.root,
						JsonPointer.formatUriFragment(["components", "schemas", ...tokens.slice(1)]),
					) === undefined
				if (name !== undefined && !missingComponentChild) {
					references.add(name)
				} else {
					const alias =
						originalBase && resource === undefined && !missingComponentChild
							? aliasOf(ref)
							: undefined
					if (alias === undefined) {
						Reflect.deleteProperty(node, "$ref")
						node["description"] = unresolved.description
					} else {
						node["$ref"] = `#/$defs/${alias}`
						references.add(alias)
					}
				}
			}
			const description = node["description"]
			if (typeof description === "string") {
				node["description"] = truncate(description, limits.maxSchemaDescriptionLength)
			}
		})
		return [...references]
	}

	const convert = (raw: Schema.Json | undefined, copied = false): ConvertedSchema => {
		if (raw === false) {
			return plain({ not: {} })
		}
		if (!isJsonObject(raw)) {
			return plain({})
		}
		let parsed: JsonSchema.Document<"draft-2020-12">
		try {
			parsed =
				document.dialect === "3.0"
					? JsonSchema.fromSchemaOpenApi3_0(raw)
					: JsonSchema.fromSchemaOpenApi3_1(raw)
		} catch {
			return plain({ description: "This schema could not be read." })
		}
		const originalBase = !embedded.has(raw)
		const references = finish(parsed.schema, originalBase)
		if (copied) {
			// The converter lifts local definitions out of its root. Definitions
			// from a copied target must stay out of the operation's namespace.
			return references.some((name) => Object.hasOwn(parsed.definitions, name))
				? plain(unresolved)
				: { schema: parsed.schema, references, local: [] }
		}
		return {
			schema: parsed.schema,
			references,
			local: Object.entries(parsed.definitions).map(([name, definition]) => {
				const schema = isSchemaObject(definition) ? definition : {}
				return [name, { schema, references: finish(schema, originalBase), local: [] }] as const
			}),
		}
	}

	const component = (name: string): ConvertedSchema | undefined => {
		if (!converted.has(name)) {
			const target = sourceByAlias.get(name)
			converted.set(
				name,
				target !== undefined
					? convert(target, true)
					: Object.hasOwn(schemas, name)
						? convert(schemas[name])
						: undefined,
			)
		}
		return converted.get(name)
	}

	return {
		convert,
		definitions: (roots, accountFor) => {
			const definitions = new Map<string, JsonSchema.JsonSchema>()
			const local = new Map<string, ConvertedSchema>()
			const reached = new Map<string, ConvertedSchema>()
			const queue = new Set<string>()
			const discoveryLimit = Math.max(limits.maxDefinitionsPerTool * 2, 64)
			const tooManyDefinitions = () =>
				new OpenApiImportError({
					reason: "too_many_definitions",
					message: `An operation reaches more than ${limits.maxDefinitionsPerTool} schemas. Simplify its schemas or exclude it with include.`,
				})
			const reach = (schema: ConvertedSchema) => {
				for (const [name, definition] of schema.local) {
					if (!local.has(name)) {
						local.set(name, definition)
					}
				}
				for (const name of schema.references) {
					queue.add(name)
					if (queue.size > discoveryLimit) {
						throw tooManyDefinitions()
					}
				}
			}
			roots.forEach(reach)
			let discoveryLength = 2
			for (const name of queue) {
				const definition = component(name) ?? local.get(name)
				const schema = definition?.schema ?? {
					description: "This schema is not defined in the document.",
				}
				discoveryLength += JSON.stringify({ [name]: schema }).length
				if (discoveryLength > Math.max(limits.maxCompiledLength * 2, 1024)) {
					throw new OpenApiImportError({
						reason: "compiled_too_large",
						message: `The compiled tools exceed ${limits.maxCompiledLength} characters of JSON. Choose fewer operations with include or simplify their schemas.`,
					})
				}
				definitions.set(name, schema)
				if (definition !== undefined) {
					reached.set(name, definition)
					reach(definition)
				}
			}
			if (definitions.size === 0) {
				return undefined
			}
			const rejected = new Set(unsafeAliases(definitions, sourceByAlias))
			const aliases = [...definitions.keys()].filter((name) => sourceByAlias.has(name))
			const rootNames = roots.flatMap(({ references }) => references)
			const reachableNames = (starts: ReadonlyArray<string>, closed: ReadonlySet<string>) => {
				const live = new Set(starts)
				for (const name of live) {
					if (!closed.has(name)) {
						for (const reference of reached.get(name)?.references ?? []) {
							live.add(reference)
						}
					}
				}
				return live
			}
			const output = (): Array<readonly [string, JsonSchema.JsonSchema]> => {
				if (rejected.size === 0) {
					return [...definitions]
				}
				const live = reachableNames(rootNames, rejected)
				const kept: Array<readonly [string, JsonSchema.JsonSchema]> = []
				for (const [name, schema] of definitions) {
					if (live.has(name)) {
						kept.push([name, rejected.has(name) ? unresolved : schema])
					}
				}
				return kept
			}
			if (aliases.length > 0) {
				const previous = reachableNames(rootNames, new Set(aliases))
				const missingDynamicNames = new Set<string>()
				const reserveDynamic = (schema: JsonSchema.JsonSchema) => {
					walkKeywordObjects(schema, (node) => {
						const ref = node["$dynamicRef"]
						const fragment = typeof ref === "string" ? ref.indexOf("#") : -1
						if (typeof ref !== "string" || fragment < 0) {
							return
						}
						const tokens = JsonPointer.parseUriFragment(ref.slice(fragment))
						const name = tokens?.[0] === "$defs" ? tokens[1] : undefined
						if (name !== undefined && !previous.has(name)) {
							missingDynamicNames.add(name)
						}
					})
				}
				for (const { schema } of roots) {
					reserveDynamic(schema)
				}
				for (const name of previous) {
					const schema = definitions.get(name)
					if (schema !== undefined && !sourceByAlias.has(name)) {
						reserveDynamic(schema)
					}
				}
				for (const name of aliases) {
					if (
						Array.from(reachableNames([name], rejected)).some((entry) =>
							missingDynamicNames.has(entry),
						)
					) {
						rejected.add(name)
					}
				}
			}
			let kept = output()
			const copied = kept.flatMap(([name]) =>
				sourceByAlias.has(name) && !rejected.has(name) ? [name] : [],
			)
			if (copied.length > 0) {
				const $defs = Object.fromEntries(kept)
				if (!schemaCompiles({ allOf: copied.map(referenceOf), $defs })) {
					// A malformed copied schema must not discard a sibling's valid constraints.
					for (const name of copied) {
						if (!schemaCompiles({ ...referenceOf(name), $defs })) {
							rejected.add(name)
						}
					}
					kept = output()
				}
			}
			if (kept.length > limits.maxDefinitionsPerTool) {
				throw tooManyDefinitions()
			}
			for (const [name, schema] of kept) {
				accountFor({ [name]: schema })
			}
			return Object.fromEntries(kept)
		},
	}
}
