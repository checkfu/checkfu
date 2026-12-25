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

const exampleOf = (type: Type, name: string): Json => {
	const [first = type] = membersOf(type).filter(
		(member) => !(member.kind === "scalar" && member.scalar === "null"),
	)
	switch (first.kind) {
		case "enum":
			return first.values[0] ?? null
		case "array":
			return [exampleOf(first.elem, name)]
		case "object":
			return objectExample(first)
		case "scalar":
			return first.scalar === "number" ? 1 : first.scalar === "boolean" ? true : `<${name}>`
		default:
			return `<${name}>`
	}
}

const objectExample = (type: ObjectType): Json => {
	const tags = type.fields.filter((field) => tagOf(field) !== undefined)
	const others = type.fields.filter((field) => field.required && !tags.includes(field))
	return Object.fromEntries(
		[...tags, ...others].map((field) => [field.wireName, exampleOf(field.type, field.wireName)]),
	)
}

interface Shape {
	readonly tag: string | undefined
	readonly example: Json
}

const shapesOf = (type: Type): ReadonlyArray<Shape> =>
	membersOf(type).flatMap((member): ReadonlyArray<Shape> => {
		if (member.kind === "array") {
			return shapesOf(member.elem).map(({ tag, example }) => ({ tag, example: [example] }))
		}
		if (member.kind !== "object") {
			return []
		}
		if (member.fields.length === 0) {
			return member.extra === undefined
				? []
				: shapesOf(member.extra).map(({ tag, example }) => ({
						tag,
						example: { "<name>": example },
					}))
		}
		const [tag] = member.fields.flatMap((field) => tagOf(field) ?? [])
		return [{ tag, example: objectExample(member) }]
	})

const MAX_SHAPES_LENGTH = 700

/**
 * Says in a flag's help how to write a JSON value whose objects carry a fixed `type` or like field: one example
 * for each shape, with the fields it must have, or only the types when the examples would fill the screen.
 */
export const shapesHelp = (type: Type): string | undefined => {
	const shapes = shapesOf(type)
	const tags = [...new Set(shapes.flatMap(({ tag }) => tag ?? []))]
	if (tags.length === 0) {
		return undefined
	}
	const examples = [...new Set(shapes.map(({ example }) => JSON.stringify(example)))].join(" or ")
	return examples.length <= MAX_SHAPES_LENGTH
		? `Shape, with the required fields: ${examples}`
		: `Types: ${tags.join(", ")}`
}
