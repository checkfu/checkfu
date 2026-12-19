import { describe, expect, it } from "@effect/vitest"
import type * as Schema from "effect/Schema"
import type * as AST from "effect/SchemaAST"
import { CheckfuApi } from "../src/Api.ts"

interface Endpoint {
	readonly params?: Schema.Top | undefined
	readonly query?: Schema.Top | undefined
	readonly payload: ReadonlyMap<string, { readonly schemas: ReadonlyArray<Schema.Top> }>
}

const DEFAULT_PATTERN_TEXT = "a string matching the RegExp "

// Every pattern check in a schema that still answers its RegExp as what it expected.
const unnamedPatterns = (root: AST.AST): ReadonlyArray<string> => {
	const seen = new Set<AST.AST>()
	const found = new Set<string>()
	const visitChecks = (checks: ReadonlyArray<AST.Check<unknown>> | undefined) => {
		for (const check of checks ?? []) {
			if (check._tag === "FilterGroup") {
				visitChecks(check.checks)
				continue
			}
			const expected = check.annotations?.expected
			if (
				check.annotations?.message === undefined &&
				typeof expected === "string" &&
				expected.startsWith(DEFAULT_PATTERN_TEXT)
			) {
				found.add(expected.slice(DEFAULT_PATTERN_TEXT.length))
			}
		}
	}
	const visit = (ast: AST.AST) => {
		if (seen.has(ast)) {
			return
		}
		seen.add(ast)
		visitChecks(ast.checks)
		for (const link of ast.encoding ?? []) {
			visit(link.to)
		}
		if (ast._tag === "Objects") {
			ast.propertySignatures.forEach((property) => visit(property.type))
			ast.indexSignatures.forEach((index) => visit(index.type))
		} else if (ast._tag === "Arrays") {
			ast.elements.forEach(visit)
			ast.rest.forEach(visit)
		} else if (ast._tag === "Union") {
			ast.types.forEach(visit)
		} else if (ast._tag === "Suspend") {
			visit(ast.thunk())
		} else if (ast._tag === "Declaration") {
			ast.typeParameters.forEach(visit)
		}
	}
	visit(root)
	return [...found]
}

const endpoints = (): ReadonlyArray<readonly [string, Endpoint]> =>
	Object.values(CheckfuApi.groups).flatMap((group) =>
		Object.entries(group.endpoints as Record<string, Endpoint>),
	)

describe("request patterns", () => {
	it("say in words what each path parameter, query parameter and body field expects, never a RegExp", () => {
		const unnamed = endpoints().flatMap(([name, endpoint]) =>
			[
				endpoint.params,
				endpoint.query,
				...[...endpoint.payload.values()].flatMap((payload) => payload.schemas),
			].flatMap((schema) =>
				schema === undefined
					? []
					: unnamedPatterns(schema.ast).map((pattern) => `${name}: ${pattern}`),
			),
		)
		expect(unnamed).toEqual([])
	})
})
