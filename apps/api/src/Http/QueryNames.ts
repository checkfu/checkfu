import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as SchemaAST from "effect/SchemaAST"

const namesOf = (ast: SchemaAST.AST): ReadonlyArray<string> | undefined => {
	const encoded = SchemaAST.toEncoded(ast)
	if (SchemaAST.isObjects(encoded)) {
		return encoded.propertySignatures.flatMap((property) =>
			typeof property.name === "string" ? [property.name] : [],
		)
	}
	if (SchemaAST.isUnion(encoded)) {
		const members = encoded.types.map(namesOf)
		return members.every((names) => names !== undefined) ? members.flat() : undefined
	}
	return undefined
}

const declared = new WeakMap<HttpApiEndpoint.Top, ReadonlySet<string> | undefined>()

/** The query parameter names an endpoint declares, or undefined when its query schema does not list them. */
const declaredNames = (endpoint: HttpApiEndpoint.Top): ReadonlySet<string> | undefined => {
	if (!declared.has(endpoint)) {
		const names = endpoint.query === undefined ? [] : namesOf(endpoint.query.ast)
		declared.set(endpoint, names === undefined ? undefined : new Set(names))
	}
	return declared.get(endpoint)
}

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

// A misspelling, a missing `_id` or plural `s`, or a bracketed form of a declared name. Names further off are
// left alone, so a newer page's parameters still reach an older server.
const isNear = (sent: string, name: string): boolean =>
	editDistance(sent, name) <= (Math.min(sent.length, name.length) >= 5 ? 2 : 1) ||
	name === `${sent}_id` ||
	name === `${sent}s` ||
	sent === `${name}s` ||
	sent.startsWith(`${name}[`)

/** The first query parameter that looks like a misspelled declared one, with the name it is close to. */
export const nearMissQueryName = (
	endpoint: HttpApiEndpoint.Top,
	sent: Iterable<string>,
): { readonly sent: string; readonly meant: string } | undefined => {
	const names = declaredNames(endpoint)
	if (names === undefined) {
		return undefined
	}
	for (const name of sent) {
		// `name[]` is how a list parameter is often sent, and is read as `name`.
		if (names.has(name) || (name.endsWith("[]") && names.has(name.slice(0, -2)))) {
			continue
		}
		for (const meant of names) {
			if (isNear(name, meant)) {
				return { sent: name, meant }
			}
		}
	}
	return undefined
}
