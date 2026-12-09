import { truncateText } from "@checkfu/sdk/Schemas"
import * as JsonPointer from "effect/JsonPointer"
import * as JsonSchema from "effect/JsonSchema"
import * as Schema from "effect/Schema"
import {
	schemaFault,
	OpenApiImportError,
	isJsonArray,
	isJsonObject,
	isSchemaObject,
} from "@checkfu/harnesses/openapi"
import { assertLocalReferences, resolvePointer, walkKeywordObjects } from "./OpenApiDocument.ts"
import type { OpenApiDocument } from "./OpenApiDocument.ts"
import type { OpenApiLimits } from "@checkfu/harnesses/openapi"

export interface ConvertedSchema {
	readonly schema: JsonSchema.JsonSchema
	readonly references: ReadonlyArray<string>
	readonly local: ReadonlyArray<readonly [string, ConvertedSchema]>
}

interface SchemaBundler {
	readonly convert: (raw: Schema.Json | undefined) => ConvertedSchema
	readonly project: (schema: JsonSchema.JsonSchema, use: SchemaUse) => JsonSchema.JsonSchema
	readonly definitions: (
		roots: ReadonlyArray<ConvertedSchema>,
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

export type SchemaUse = "request" | "response"

const branches = ["allOf", "anyOf", "oneOf"] as const
const valueSchemas = ["items", "additionalProperties", "not"] as const
const schemaArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : [])

// The converter represents the nullable single-allOf shorthand as a union.
// Remember its origin without changing the authored or advertised schema.
const rememberNullable = (
	source: JsonSchema.JsonSchema,
	converted: JsonSchema.JsonSchema,
	nullable: WeakSet<JsonSchema.JsonSchema>,
): void => {
	const visit = (before: unknown, after: unknown) => {
		if (isSchemaObject(before) && isSchemaObject(after)) {
			rememberNullable(before, after, nullable)
		}
	}
	const shorthand =
		source["nullable"] === true &&
		typeof source["type"] !== "string" &&
		source["anyOf"] === undefined &&
		schemaArray(source["allOf"]).length === 1
	if (shorthand) {
		nullable.add(converted)
	}
	for (const keyword of branches) {
		const next = schemaArray(converted[shorthand && keyword === "allOf" ? "anyOf" : keyword])
		schemaArray(source[keyword]).forEach((value, index) => visit(value, next[index]))
	}
	for (const keyword of valueSchemas) {
		visit(source[keyword], converted[keyword])
	}
	const before = source["properties"]
	const after = converted["properties"]
	if (isSchemaObject(before) && isSchemaObject(after)) {
		Object.entries(before).forEach(([name, value]) => visit(value, after[name]))
	}
}

const tooManyDefinitions = (limits: OpenApiLimits) =>
	new OpenApiImportError({
		reason: "too_many_definitions",
		message: `An operation reaches more than ${limits.maxDefinitionsPerTool} schemas. Simplify its schemas or exclude it with include.`,
	})

const directionalRequired = (
	root: Schema.JsonObject,
	use: SchemaUse,
	nullable: WeakSet<JsonSchema.JsonSchema>,
	limits: OpenApiLimits,
): JsonSchema.JsonSchema => {
	const excluded = use === "request" ? "readOnly" : "writeOnly"
	const included = use === "request" ? "writeOnly" : "readOnly"
	let annotated = false
	walkKeywordObjects(root, (node) => {
		annotated ||= node[excluded] === true
	})
	if (!annotated) {
		return root
	}

	type Fields = ReadonlyMap<string, number>
	// Null preserves requirements beneath negation or exclusive alternatives.
	type Direction = Fields | null
	const targetOf = (node: JsonSchema.JsonSchema) => {
		const ref = node["$ref"]
		const target = typeof ref === "string" ? resolvePointer(root, ref, true) : undefined
		return isSchemaObject(target) ? target : undefined
	}
	const related = (
		schema: JsonSchema.JsonSchema,
		branch: "conjuncts" | "annotations" | "requirements",
	) => {
		const seen = new Set([schema])
		for (const node of seen) {
			const target = targetOf(node)
			if (target !== undefined) {
				seen.add(target)
			}
			const all = schemaArray(node["allOf"])
			all.filter(isSchemaObject).forEach((child) => seen.add(child))
			if (branch === "requirements" || (branch === "annotations" && nullable.has(node))) {
				schemaArray(node["anyOf"])
					.filter(isSchemaObject)
					.forEach((child) => seen.add(child))
			}
		}
		return seen
	}
	const flags = new WeakMap<JsonSchema.JsonSchema, number>()
	const annotations = (property: JsonSchema.JsonSchema): number => {
		const known = flags.get(property)
		if (known !== undefined) {
			return known
		}
		let kind = 0
		for (const node of related(property, "annotations")) {
			kind |= (node[excluded] === true ? 1 : 0) | (node[included] === true ? 2 : 0)
		}
		flags.set(property, kind)
		return kind
	}
	const scopes = new WeakMap<JsonSchema.JsonSchema, Fields>()
	const scopeOf = (schema: JsonSchema.JsonSchema): Fields => {
		const known = scopes.get(schema)
		if (known !== undefined) {
			return known
		}
		const fields = new Map<string, number>()
		for (const node of related(schema, "conjuncts")) {
			const properties = node["properties"]
			if (isSchemaObject(properties)) {
				for (const [name, property] of Object.entries(properties)) {
					if (isSchemaObject(property)) {
						const flag = annotations(property)
						if (flag !== 0) {
							fields.set(name, (fields.get(name) ?? 0) | flag)
						}
					}
				}
			}
		}
		scopes.set(schema, fields)
		return fields
	}
	const requiredNames = new WeakMap<JsonSchema.JsonSchema, ReadonlyArray<string>>()
	const requirementsOf = (schema: JsonSchema.JsonSchema): ReadonlyArray<string> => {
		const known = requiredNames.get(schema)
		if (known !== undefined) {
			return known
		}
		const names = new Set<string>()
		for (const node of related(schema, "requirements")) {
			for (const name of schemaArray(node["required"])) {
				if (typeof name === "string") {
					names.add(name)
				}
			}
		}
		const ordered = [...names].sort()
		requiredNames.set(schema, ordered)
		return ordered
	}
	const merge = (parent: Fields, local: Fields): Fields => {
		const added = Array.from(local).filter(
			([name, flag]) => ((parent.get(name) ?? 0) & flag) !== flag,
		)
		return added.length === 0
			? parent
			: new Map([
					...parent,
					...added.map(([name, flag]) => [name, (parent.get(name) ?? 0) | flag] as const),
				])
	}
	const childScope = (
		keyword: string,
		child: JsonSchema.JsonSchema,
		parent: Direction,
	): Direction => {
		if (parent === null || keyword === "not" || keyword === "oneOf") {
			return null
		}
		if (keyword === "allOf") {
			return parent
		}
		const local = scopeOf(child)
		return keyword === "anyOf" ? merge(parent, local) : local
	}

	const generated = new Set<JsonSchema.JsonSchema>()
	if (use === "request") {
		// The operation declares whether its body and parameters are present.
		generated.add(root)
		const groups = root["properties"]
		if (isJsonObject(groups)) {
			for (const name of ["path", "query", "headers"]) {
				const group = groups[name]
				if (isJsonObject(group)) {
					generated.add(group)
				}
			}
		}
	}
	const isOmitted = (node: JsonSchema.JsonSchema, value: unknown, direction: Direction) =>
		typeof value === "string" && !generated.has(node) && direction?.get(value) === 1

	const signatureOf = (target: JsonSchema.JsonSchema, direction: Direction) =>
		direction === null
			? "null"
			: JSON.stringify(requirementsOf(target).map((name) => direction.get(name) ?? 0))
	const equivalent = (start: JsonSchema.JsonSchema, left: Direction, right: Direction): boolean => {
		const seen = new WeakMap<JsonSchema.JsonSchema, Set<string>>()
		const pending = [{ schema: start, left, right }]
		let remaining = limits.maxCompiledLength
		for (const { schema, left, right } of pending) {
			if (remaining-- <= 0) {
				return false
			}
			const a = signatureOf(schema, left)
			const b = signatureOf(schema, right)
			if (a === b) {
				continue
			}
			const key = `${a}:${b}`
			const visits = seen.get(schema) ?? new Set<string>()
			if (visits.has(key)) {
				continue
			}
			visits.add(key)
			seen.set(schema, visits)
			if (
				schemaArray(schema["required"]).some(
					(name) => isOmitted(schema, name, left) !== isOmitted(schema, name, right),
				)
			) {
				return false
			}
			const target = targetOf(schema)
			if (target !== undefined) {
				pending.push({ schema: target, left, right })
			}
			const addChild = (schema: JsonSchema.JsonSchema, keyword: string) => {
				pending.push({
					schema,
					left: childScope(keyword, schema, left),
					right: childScope(keyword, schema, right),
				})
			}
			const properties = schema["properties"]
			if (isSchemaObject(properties)) {
				Object.values(properties)
					.filter(isSchemaObject)
					.forEach((child) => addChild(child, "properties"))
			}
			for (const keyword of valueSchemas) {
				const child = schema[keyword]
				if (isSchemaObject(child)) {
					addChild(child, keyword)
				}
			}
			for (const keyword of branches) {
				schemaArray(schema[keyword])
					.filter(isSchemaObject)
					.forEach((child) => addChild(child, keyword))
			}
		}
		return true
	}

	const scopeAt = (tokens: ReadonlyArray<string>): Direction | undefined => {
		let direction: Direction = scopeOf(root)
		for (let index = 0; index < tokens.length;) {
			const keyword = tokens[index]
			if (keyword === undefined) {
				return undefined
			}
			const nested =
				keyword === "properties" || keyword === "$defs" || branches.some((key) => key === keyword)
			if (!nested && !valueSchemas.some((key) => key === keyword)) {
				return undefined
			}
			index += nested ? 2 : 1
			const child = resolvePointer(
				root,
				JsonPointer.formatUriFragment(tokens.slice(0, index)),
				true,
			)
			if (index > tokens.length || !isSchemaObject(child)) {
				return undefined
			}
			direction = childScope(keyword, child, direction)
		}
		return direction
	}

	const source = root["$defs"]
	const definitions = new Map(isJsonObject(source) ? Object.entries(source) : [])
	type Variant = { name: string; target: JsonSchema.JsonSchema; direction: Direction }
	const variants = new Map<string, ReadonlyArray<Variant>>()
	const variantDefinitions = new Map<string, Variant>()
	const definitionNames = new Set(definitions.keys())
	const reference = (ref: string, direction: Direction): string => {
		const target = resolvePointer(root, ref, true)
		const tokens = JsonPointer.parseUriFragment(ref)
		if (!isSchemaObject(target) || tokens === undefined) {
			return ref
		}
		const site = scopeAt(tokens)
		if (site !== undefined && equivalent(target, direction, site)) {
			return ref
		}
		const pointer = JsonPointer.formatUriFragment(tokens)
		const prior = variants.get(pointer) ?? []
		let name = prior.find((variant) => equivalent(target, direction, variant.direction))?.name
		if (name === undefined) {
			if (definitionNames.size >= Math.max(limits.maxDefinitionsPerTool * 2, 64)) {
				throw tooManyDefinitions(limits)
			}
			let index = variantDefinitions.size + 1
			do {
				name = `openapi-use-${index++}`
			} while (definitionNames.has(name))
			definitionNames.add(name)
			const variant = { name, target, direction }
			variants.set(pointer, [...prior, variant])
			variantDefinitions.set(name, variant)
		}
		return `#/$defs/${name}`
	}

	const project = (
		node: JsonSchema.JsonSchema,
		direction: Direction = scopeOf(node),
	): JsonSchema.JsonSchema => {
		const next = { ...node }
		const projectChild = <Value>(value: Value, keyword: string): JsonSchema.JsonSchema | Value =>
			isSchemaObject(value) ? project(value, childScope(keyword, value, direction)) : value
		const required = node["required"]
		if (Array.isArray(required)) {
			const names = required.filter((name: unknown) => !isOmitted(node, name, direction))
			if (names.length === 0 && required.length > 0) {
				Reflect.deleteProperty(next, "required")
			} else if (names.length < required.length) {
				next["required"] = names
			}
		}
		const ref = node["$ref"]
		if (typeof ref === "string") {
			next["$ref"] = reference(ref, direction)
		}
		const properties = node["properties"]
		if (isSchemaObject(properties)) {
			next["properties"] = Object.fromEntries(
				Object.entries(properties).map(([name, value]) => [
					name,
					projectChild(value, "properties"),
				]),
			)
		}
		for (const keyword of branches) {
			const values = node[keyword]
			if (Array.isArray(values)) {
				next[keyword] = values.map((value: unknown) => projectChild(value, keyword))
			}
		}
		for (const keyword of valueSchemas) {
			if (isSchemaObject(node[keyword])) {
				next[keyword] = projectChild(node[keyword], keyword)
			}
		}
		return next
	}

	// Preserve each reference at its original location if the required lists
	// agree. Otherwise use a separate definition for that application only.
	const next = project(root)
	Reflect.deleteProperty(next, "$defs")
	const reachable = new Set<string>()
	const collect = (schema: JsonSchema.JsonSchema) =>
		walkKeywordObjects(schema, (node) => {
			const ref = node["$ref"]
			const path = typeof ref === "string" ? JsonPointer.parseUriFragment(ref) : undefined
			if (path?.[0] === "$defs" && path[1] !== undefined) {
				reachable.add(path[1])
			}
		})
	collect(next)
	const compiled = new Map<string, JsonSchema.JsonSchema | Schema.Json>()
	for (const name of reachable) {
		const variant = variantDefinitions.get(name)
		const source = variant?.target ?? definitions.get(name)
		if (source === undefined) {
			continue
		}
		if (compiled.size >= limits.maxDefinitionsPerTool) {
			throw tooManyDefinitions(limits)
		}
		const schema = isSchemaObject(source) ? project(source, variant?.direction) : source
		compiled.set(name, schema)
		if (isSchemaObject(schema)) {
			collect(schema)
		}
	}
	const kept = Array.from(definitionNames).flatMap((name) => {
		const schema = compiled.get(name)
		return schema === undefined ? [] : [[name, schema] as const]
	})
	return kept.length === 0 ? next : { ...next, $defs: Object.fromEntries(kept) }
}

export const makeSchemaBundler = (
	document: OpenApiDocument,
	limits: OpenApiLimits,
): SchemaBundler => {
	const components = document.root["components"]
	const schemas =
		isJsonObject(components) && isJsonObject(components["schemas"]) ? components["schemas"] : {}
	const converted = new Map<string, ConvertedSchema | undefined>()
	const nullable = new WeakSet<JsonSchema.JsonSchema>()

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
		assertLocalReferences(raw)
		let parsed: JsonSchema.Document<"draft-2020-12">
		try {
			parsed =
				document.dialect === "3.0"
					? JsonSchema.fromSchemaOpenApi3_0(raw)
					: JsonSchema.fromSchemaOpenApi3_1(raw)
		} catch {
			return plain({ description: "This schema could not be read." })
		}
		if (document.dialect === "3.0") {
			rememberNullable(raw, parsed.schema, nullable)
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
		project: (schema, use) =>
			document.dialect === "3.0" && isJsonEnvelope(schema)
				? directionalRequired(schema, use, nullable, limits)
				: schema,
		definitions: (roots) => {
			const definitions = new Map<string, JsonSchema.JsonSchema>()
			const local = new Map<string, ConvertedSchema>()
			const reached = new Map<string, ConvertedSchema>()
			const queue = new Set<string>()
			const discoveryLimit = Math.max(limits.maxDefinitionsPerTool * 2, 64)
			const reach = (schema: ConvertedSchema) => {
				for (const [name, definition] of schema.local) {
					if (!local.has(name)) {
						local.set(name, definition)
					}
				}
				for (const name of schema.references) {
					queue.add(name)
					if (queue.size > discoveryLimit) {
						throw tooManyDefinitions(limits)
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
				throw tooManyDefinitions(limits)
			}
			return Object.fromEntries(kept)
		},
	}
}
