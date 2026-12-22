import type * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import * as SchemaIssue from "effect/SchemaIssue"

const editDistance = (a: string, b: string): number => {
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
	for (let i = 1; i <= a.length; i++) {
		const current = [i]
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(
				(previous[j] ?? 0) + 1,
				(current[j - 1] ?? 0) + 1,
				(previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
			)
		}
		previous = current
	}
	return previous[b.length] ?? 0
}

/** Compare request names without computing a distance for unrelated lengths. */
export const closeSpelling = (a: string, b: string) => {
	const limit = Math.min(a.length, b.length) >= 5 ? 2 : 1
	return Math.abs(a.length - b.length) <= limit && editDistance(a, b) <= limit
}

const correction = (ast: SchemaAST.AST, key: string) => {
	if (!SchemaAST.isObjects(ast)) {
		return undefined
	}
	let match: string | undefined
	for (const { name } of ast.propertySignatures) {
		if (typeof name === "string" && closeSpelling(key, name)) {
			if (match !== undefined) {
				return undefined
			}
			match = name
		}
	}
	return match
}

const formatIssue = SchemaIssue.makeFormatterDefault()

const unknownField = (
	issue: SchemaIssue.Issue,
	path: ReadonlyArray<PropertyKey>,
): string | undefined => {
	switch (issue._tag) {
		case "Encoding":
			return unknownField(issue.issue, path)
		case "Pointer":
			return unknownField(issue.issue, [...path, ...issue.path])
		case "Composite":
		case "AnyOf": {
			const [only] = issue.issues
			return only !== undefined && issue.issues.length === 1 ? unknownField(only, path) : undefined
		}
		case "UnexpectedKey": {
			const key = path.at(-1)
			if (typeof key !== "string") {
				return undefined
			}
			const name = correction(issue.ast, key)
			const hint = name === undefined ? "" : ` Did you mean ${JSON.stringify(name)}?`
			const message = `Unknown field ${JSON.stringify(key)}.${hint}`
			return path.length === 1
				? message
				: formatIssue(new SchemaIssue.Pointer(path, new SchemaIssue.InvalidValue({ message })))
		}
		default:
			return undefined
	}
}

/** Describe an unexpected request field using its declared siblings and path. */
export const requestSchemaMessage = (error: Schema.SchemaError) =>
	unknownField(error.issue, []) ?? error.message
