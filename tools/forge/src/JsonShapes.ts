import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type { Field, Json, ObjectType, Type } from "@cloudflare/forge"

const resolve = (type: Type): Type => (type.kind === "model" ? resolve(type.model.type) : type)

/** The members of a union with every nested union opened; any other type is its own only member. */
const membersOf = (type: Type): ReadonlyArray<Type> => {
	const resolved = resolve(type)
	return resolved.kind === "union" ? resolved.members.flatMap(membersOf) : [resolved]
}

const isNull = (type: Type) => type.kind === "scalar" && type.scalar === "null"

/** The one text a field can hold, such as the `type` that tells the shapes of a union apart. */
const tagOf = (field: Field): string | undefined => {
	const type = resolve(field.type)
	const [only] = type.kind === "enum" && type.values.length === 1 ? type.values : []
	return typeof only === "string" ? only : undefined
}

/** What the parsed types leave out, by field name. */
export interface Bounds {
	/** The lowest number each field takes. */
	readonly minimums: ReadonlyMap<string, number>
	/** The fields that hold a list of a fixed length, whose parsed type is unknown. */
	readonly fixedLists: ReadonlySet<string>
}

/** Reads the bounds from an OpenAPI document. A name used with several minimums gets the highest. */
export const readBounds = (openApiJson: string): Bounds => {
	const minimums = new Map<string, number>()
	const fixedLists = new Set<string>()
	const visit = (node: Schema.Json): void => {
		if (typeof node !== "object" || node === null) {
			return
		}
		if (Predicate.hasProperty(node, "properties") && Predicate.isObject(node.properties)) {
			for (const [name, field] of Object.entries(node.properties)) {
				if (Predicate.hasProperty(field, "minimum") && typeof field.minimum === "number") {
					minimums.set(name, Math.max(field.minimum, minimums.get(name) ?? 1))
				}
				if (Predicate.hasProperty(field, "prefixItems")) {
					fixedLists.add(name)
				}
			}
		}
		Object.values(node).forEach(visit)
	}
	visit(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(openApiJson))
	return { minimums, fixedLists }
}

const exampleOf = (type: Type, name: string, bounds: Bounds): Json => {
	const [first = type] = membersOf(type).filter((member) => !isNull(member))
	switch (first.kind) {
		case "enum":
			return first.values[0] ?? null
		case "array":
			return [exampleOf(first.elem, name, bounds)]
		case "object":
			return objectExample(first, bounds)
		case "scalar":
			if (first.scalar === "number") {
				return bounds.minimums.get(name) ?? 1
			}
			if (first.scalar === "boolean") {
				return true
			}
			return first.scalar === "unknown" && bounds.fixedLists.has(name) ? [`<${name}>`] : `<${name}>`
		default:
			return `<${name}>`
	}
}

const objectExample = (type: ObjectType, bounds: Bounds): Json => {
	const tags = type.fields.filter((field) => tagOf(field) !== undefined)
	const others = type.fields.filter((field) => field.required && !tags.includes(field))
	return Object.fromEntries(
		[...tags, ...others].map((field) => [
			field.wireName,
			exampleOf(field.type, field.wireName, bounds),
		]),
	)
}

interface Shape {
	readonly tag: string | undefined
	readonly example: Json
}

const shapesOf = (type: Type, bounds: Bounds): ReadonlyArray<Shape> =>
	membersOf(type).flatMap((member): ReadonlyArray<Shape> => {
		if (member.kind === "array") {
			return shapesOf(member.elem, bounds).map(({ tag, example }) => ({
				tag,
				example: [example],
			}))
		}
		if (member.kind !== "object") {
			return []
		}
		if (member.fields.length === 0) {
			return member.extra === undefined
				? []
				: shapesOf(member.extra, bounds).map(({ tag, example }) => ({
						tag,
						example: { "<name>": example },
					}))
		}
		const [tag] = member.fields.flatMap((field) => tagOf(field) ?? [])
		return [{ tag, example: objectExample(member, bounds) }]
	})

const MAX_SHAPES_LENGTH = 700

const shapesText = (shapes: ReadonlyArray<Shape>): string | undefined => {
	const text = [...new Set(shapes.map(({ example }) => JSON.stringify(example)))].join(" or ")
	return text.length <= MAX_SHAPES_LENGTH ? text : undefined
}

const tagsOf = (shapes: ReadonlyArray<Shape>): ReadonlyArray<string> => [
	...new Set(shapes.flatMap(({ tag }) => tag ?? [])),
]

/**
 * Says in a flag's help how to write a list, or a JSON value whose objects carry a fixed `type` or like field: one
 * example for each shape, with the fields it must have, or only the types when the examples would fill the screen.
 */
export const shapesHelp = (type: Type, name: string, bounds: Bounds): string | undefined => {
	const shapes = shapesOf(type, bounds)
	const tags = tagsOf(shapes)
	if (tags.length === 0) {
		return membersOf(type).every((member) => member.kind === "array" || isNull(member))
			? `A list, for example ${JSON.stringify(exampleOf(type, name, bounds))}`
			: undefined
	}
	const examples = shapesText(shapes)
	return examples === undefined
		? `Types: ${tags.join(", ")}`
		: `Shape, with the required fields: ${examples}`
}

/** A list with one object, for a type that is a list of objects. */
export const objectListExample = (type: Type, bounds: Bounds): string | undefined => {
	const list = shapesOf(type, bounds).find(
		({ example }) => Array.isArray(example) && Predicate.isObject(example[0]),
	)
	return list === undefined ? undefined : JSON.stringify(list.example)
}

/** How to write one field of a request body: an example for each of its shapes, or the types it takes. */
export const bodyFieldHelp = (name: string, type: Type, bounds: Bounds): string => {
	const shapes = shapesOf(type, bounds)
	const values =
		shapes.length === 0 ? [{ tag: undefined, example: exampleOf(type, name, bounds) }] : shapes
	return (
		shapesText(values.map(({ tag, example }) => ({ tag, example: { [name]: example } }))) ??
		`${name} with the type ${tagsOf(values).join(", ")}`
	)
}
