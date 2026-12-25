import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type { Field, Json, ObjectType, Type } from "@cloudflare/forge"

const resolve = (type: Type): Type => (type.kind === "model" ? resolve(type.model.type) : type)

/** The members of a union with every nested union opened; any other type is its own only member. */
const membersOf = (type: Type): ReadonlyArray<Type> => {
	const resolved = resolve(type)
	return resolved.kind === "union" ? resolved.members.flatMap(membersOf) : [resolved]
}

/** The one text a field can hold, such as the `type` that tells the shapes of a union apart. */
const tagOf = (field: Field): string | undefined => {
	const type = resolve(field.type)
	const [only] = type.kind === "enum" && type.values.length === 1 ? type.values : []
	return typeof only === "string" ? only : undefined
}

/** The lowest number each field takes, by its name: the parsed types carry no bounds. */
export type Minimums = ReadonlyMap<string, number>

/** Reads the minimums from an OpenAPI document. A name used with several gets the highest. */
export const numberMinimums = (openApiJson: string): Minimums => {
	const minimums = new Map<string, number>()
	const visit = (node: Schema.Json): void => {
		if (typeof node !== "object" || node === null) {
			return
		}
		if (Predicate.hasProperty(node, "properties") && Predicate.isObject(node.properties)) {
			for (const [name, field] of Object.entries(node.properties)) {
				if (Predicate.hasProperty(field, "minimum") && typeof field.minimum === "number") {
					minimums.set(name, Math.max(field.minimum, minimums.get(name) ?? 1))
				}
			}
		}
		Object.values(node).forEach(visit)
	}
	visit(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(openApiJson))
	return minimums
}

const exampleOf = (type: Type, name: string, minimums: Minimums): Json => {
	const [first = type] = membersOf(type).filter(
		(member) => !(member.kind === "scalar" && member.scalar === "null"),
	)
	switch (first.kind) {
		case "enum":
			return first.values[0] ?? null
		case "array":
			return [exampleOf(first.elem, name, minimums)]
		case "object":
			return objectExample(first, minimums)
		case "scalar":
			return first.scalar === "number"
				? (minimums.get(name) ?? 1)
				: first.scalar === "boolean"
					? true
					: `<${name}>`
		default:
			return `<${name}>`
	}
}

const objectExample = (type: ObjectType, minimums: Minimums): Json => {
	const tags = type.fields.filter((field) => tagOf(field) !== undefined)
	const others = type.fields.filter((field) => field.required && !tags.includes(field))
	return Object.fromEntries(
		[...tags, ...others].map((field) => [
			field.wireName,
			exampleOf(field.type, field.wireName, minimums),
		]),
	)
}

interface Shape {
	readonly tag: string | undefined
	readonly example: Json
}

const shapesOf = (type: Type, minimums: Minimums): ReadonlyArray<Shape> =>
	membersOf(type).flatMap((member): ReadonlyArray<Shape> => {
		if (member.kind === "array") {
			return shapesOf(member.elem, minimums).map(({ tag, example }) => ({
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
				: shapesOf(member.extra, minimums).map(({ tag, example }) => ({
						tag,
						example: { "<name>": example },
					}))
		}
		const [tag] = member.fields.flatMap((field) => tagOf(field) ?? [])
		return [{ tag, example: objectExample(member, minimums) }]
	})

const MAX_SHAPES_LENGTH = 700

/**
 * Says in a flag's help how to write a JSON value whose objects carry a fixed `type` or like field: one example
 * for each shape, with the fields it must have, or only the types when the examples would fill the screen.
 */
export const shapesHelp = (type: Type, minimums: Minimums): string | undefined => {
	const shapes = shapesOf(type, minimums)
	const tags = [...new Set(shapes.flatMap(({ tag }) => tag ?? []))]
	if (tags.length === 0) {
		return undefined
	}
	const examples = [...new Set(shapes.map(({ example }) => JSON.stringify(example)))].join(" or ")
	return examples.length <= MAX_SHAPES_LENGTH
		? `Shape, with the required fields: ${examples}`
		: `Types: ${tags.join(", ")}`
}
