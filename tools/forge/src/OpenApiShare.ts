import * as Api from "@checkfu/sdk/Api"
import * as Schemas from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { withListedValues } from "./OpenApiExport.ts"

const MIN_SHARED_CHARACTERS = 300
const SCHEMAS = "#/components/schemas/"
const RESPONSES = "#/components/responses/"

const isList = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value)
const isObject = (value: Schema.Json): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !isList(value)
const decodeJson = Schema.decodeUnknownSync(Schema.Json)
const JsonFields = Schema.Record(Schema.String, Schema.Json)
const Document = Schema.fromJsonString(
	Schema.StructWithRest(
		Schema.Struct({
			paths: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.JsonObject)),
			components: Schema.StructWithRest(
				Schema.Struct({ schemas: Schema.Record(Schema.String, Schema.Json) }),
				[JsonFields],
			),
		}),
		[JsonFields],
	),
)
export const decodeDocument = Schema.decodeUnknownSync(Document)

const decodeErrorResponse = Schema.decodeUnknownOption(
	Schema.Struct({
		content: Schema.Struct({
			"application/json": Schema.Struct({
				schema: Schema.Struct({
					properties: Schema.Struct({
						type: Schema.Struct({ enum: Schema.Tuple([Schema.Literal("error")]) }),
						error: Schema.Struct({
							properties: Schema.Struct({
								type: Schema.Struct({ enum: Schema.Tuple([Schema.String]) }),
							}),
						}),
					}),
				}),
			}),
		}),
	}),
)

const mapObject = (
	value: Schema.JsonObject,
	map: (value: Schema.Json, key: string) => Schema.Json,
): Schema.JsonObject =>
	Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, map(entry, key)]))

const byName = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]) =>
	left < right ? -1 : 1

export const makeShapeOf = () => {
	const shapes = new WeakMap<object, string>()
	const shapeOf = (schema: Schema.Json): string => {
		if (typeof schema !== "object" || schema === null) {
			return JSON.stringify(schema)
		}
		const known = shapes.get(schema)
		if (known !== undefined) {
			return known
		}
		const shape = isList(schema)
			? `[${schema.map(shapeOf).join(",")}]`
			: `{${Object.entries(schema)
					.toSorted(byName)
					.map(([key, value]) => `${JSON.stringify(key)}:${shapeOf(value)}`)
					.join(",")}}`
		shapes.set(schema, shape)
		return shape
	}
	return shapeOf
}

/**
 * A schema read on its own allows unknown keys, names its definitions `$defs` and keeps a growing field's
 * values inside `allOf`; the API's does none of these.
 */
const asInDocument = (schema: Schema.Json): Schema.Json => {
	const read = withListedValues(schema)
	return isList(read)
		? read.map(asInDocument)
		: isObject(read)
			? mapObject(read, (value, key) =>
					key === "additionalProperties" && value === true && read["properties"] !== undefined
						? false
						: key === "$ref" && typeof value === "string"
							? value.replace("#/$defs/", SCHEMAS)
							: asInDocument(value),
				)
			: read
}

export const MAX_PUBLISHED_BYTES = 1_500_000

/** Keep operations and component definitions on separate lines for review. */
const formatDocument = (value: Schema.Json, indent = ""): string => {
	if (indent.length === 3 || !isObject(value)) {
		return JSON.stringify(value)
	}
	const next = indent + "\t"
	const entries = Object.entries(value).map(
		([name, item]) => `${next}${JSON.stringify(name)}: ${formatDocument(item, next)}`,
	)
	return entries.length === 0 ? "{}" : `{\n${entries.join(",\n")}\n${indent}}`
}

/**
 * Writes each large schema the SDK exports by name, and each error response, once under
 * `components`, and refers to it everywhere else.
 */
export const shareOpenApiSchemas = (openApiJson: string): string => {
	const document = decodeDocument(openApiJson)
	const shapeOf = makeShapeOf()
	const declared = document.components.schemas
	const names = new Map<string, string>()
	const offer = (name: string, schema: Schema.Json) => {
		const shape = shapeOf(schema)
		if (shape.length >= MIN_SHARED_CHARACTERS && !names.has(shape)) {
			names.set(shape, name)
		}
	}
	for (const [name, schema] of Object.entries(declared)) {
		offer(name, schema)
	}
	for (const [name, value] of [...Object.entries(Schemas), ...Object.entries(Api)]) {
		if (Schema.isSchema(value) && !Object.hasOwn(declared, name)) {
			offer(name, asInDocument(decodeJson(Schema.toJsonSchemaDocument(value).schema)))
		}
	}

	const shared = new Map<string, Schema.Json>()
	const share = (value: Schema.Json, within?: string): Schema.Json => {
		if (isList(value)) {
			return value.map((entry) => share(entry))
		}
		if (!isObject(value)) {
			return value
		}
		const name = names.get(shapeOf(value))
		if (name === undefined || name === within) {
			return mapObject(value, (entry) => share(entry))
		}
		if (!shared.has(name)) {
			shared.set(name, null)
			shared.set(name, share(value, name))
		}
		return { $ref: SCHEMAS + name }
	}

	const responses = new Map<string, Schema.Json>()
	const shareResponse = (response: Schema.Json): Schema.Json => {
		const type = Option.getOrUndefined(decodeErrorResponse(response))?.content["application/json"]
			.schema.properties.error.properties.type.enum[0]
		const body = share(response)
		if (type === undefined) {
			return body
		}
		const name = type.replaceAll(/(?:^|_)([a-z])/gu, (_, letter: string) => letter.toUpperCase())
		const known = responses.get(name)
		if (known !== undefined && shapeOf(known) !== shapeOf(body)) {
			return body
		}
		responses.set(name, body)
		return { $ref: RESPONSES + name }
	}

	const paths = Object.fromEntries(
		Object.entries(document.paths).map(([path, item]) => [
			path,
			Object.fromEntries(
				Object.entries(item).map(([method, operation]) => [
					method,
					mapObject(operation, (value, key) =>
						key === "responses" && isObject(value) ? mapObject(value, shareResponse) : share(value),
					),
				]),
			),
		]),
	)
	const bodies = Object.entries(declared).map(
		([name, schema]) => [name, share(schema, name)] as const,
	)
	const components = {
		...document.components,
		responses: Object.fromEntries([...responses].toSorted(byName)),
		schemas: Object.fromEntries([
			...bodies,
			...[...shared].filter(([name]) => !Object.hasOwn(declared, name)).toSorted(byName),
		]),
	}
	const published = formatDocument({ ...document, paths, components }) + "\n"
	const bytes = Buffer.byteLength(published)
	if (bytes >= MAX_PUBLISHED_BYTES) {
		throw new Error(
			`openapi.json is ${bytes} bytes. Keep it below ${MAX_PUBLISHED_BYTES} bytes by sharing repeated schemas.`,
		)
	}
	return published
}
