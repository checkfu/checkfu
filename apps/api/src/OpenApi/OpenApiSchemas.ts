import { truncateText } from "@checkfu/domain/Session/TextBounds"
import * as JsonPointer from "effect/JsonPointer"
import * as JsonSchema from "effect/JsonSchema"
import type * as Schema from "effect/Schema"
import { walkKeywordObjects } from "./OpenApiDocument.ts"
import type { OpenApiDocument } from "./OpenApiDocument.ts"
import { OpenApiImportError, isJsonObject, isSchemaObject } from "./OpenApiTypes.ts"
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

const definitionName = (ref: string): string | undefined => {
	const tokens = JsonPointer.parseUriFragment(ref)
	return tokens?.[0] === "$defs" ? tokens[1] : undefined
}

const plain = (schema: JsonSchema.JsonSchema): ConvertedSchema => ({
	schema,
	references: [],
	local: [],
})

export const makeSchemaBundler = (
	document: OpenApiDocument,
	limits: OpenApiLimits,
): SchemaBundler => {
	const components = document.root["components"]
	const schemas =
		isJsonObject(components) && isJsonObject(components["schemas"]) ? components["schemas"] : {}
	const converted = new Map<string, ConvertedSchema | undefined>()

	const finish = (schema: JsonSchema.JsonSchema): Array<string> => {
		const references = new Set<string>()
		walkKeywordObjects(schema, (node) => {
			const ref = node["$ref"]
			if (typeof ref === "string") {
				const name = definitionName(ref)
				if (name === undefined) {
					Reflect.deleteProperty(node, "$ref")
					node["description"] = "A reference that could not be resolved was left out."
				} else {
					references.add(name)
				}
			}
			const description = node["description"]
			if (typeof description === "string") {
				node["description"] = truncate(description, limits.maxSchemaDescriptionLength)
			}
		})
		return [...references]
	}

	const convert = (raw: Schema.Json | undefined): ConvertedSchema => {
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
		return {
			schema: parsed.schema,
			references: finish(parsed.schema),
			local: Object.entries(parsed.definitions).map(([name, definition]) => {
				const schema = isSchemaObject(definition) ? definition : {}
				return [name, { schema, references: finish(schema), local: [] }] as const
			}),
		}
	}

	const component = (name: string): ConvertedSchema | undefined => {
		if (!converted.has(name)) {
			converted.set(name, Object.hasOwn(schemas, name) ? convert(schemas[name]) : undefined)
		}
		return converted.get(name)
	}

	return {
		convert,
		definitions: (roots, accountFor) => {
			const definitions = new Map<string, JsonSchema.JsonSchema>()
			const local = new Map<string, ConvertedSchema>()
			const queue = new Set<string>()
			const reach = (schema: ConvertedSchema) => {
				for (const [name, definition] of schema.local) {
					if (!local.has(name)) {
						local.set(name, definition)
					}
				}
				for (const name of schema.references) {
					queue.add(name)
					if (queue.size > limits.maxDefinitionsPerTool) {
						throw new OpenApiImportError({
							reason: "too_many_definitions",
							message: `An operation reaches more than ${limits.maxDefinitionsPerTool} schemas. Simplify its schemas or exclude it with include.`,
						})
					}
				}
			}
			roots.forEach(reach)
			for (const name of queue) {
				const definition = component(name) ?? local.get(name)
				const schema = definition?.schema ?? {
					description: "This schema is not defined in the document.",
				}
				accountFor({ [name]: schema })
				definitions.set(name, schema)
				if (definition !== undefined) {
					reach(definition)
				}
			}
			return definitions.size === 0 ? undefined : Object.fromEntries(definitions)
		},
	}
}
