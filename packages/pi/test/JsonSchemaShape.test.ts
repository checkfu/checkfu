import type { Json } from "effect/Schema"
import { describe, expect, it } from "vitest"
import { schemaShapeFault } from "../src/Pi/JsonSchemaShape.ts"
import { schemaFault } from "../src/Pi/PiSchemaFault.ts"

describe("schemaShapeFault", () => {
	it("names the first keyword no JSON Schema allows by its pointer", () => {
		expect(schemaShapeFault({ type: "bogus" })).toBe(
			'/type is "bogus": it names null, boolean, object, array, number, integer or string, once each.',
		)
		expect(schemaShapeFault({ type: "object", properties: { a: { type: "bogus" } } })).toMatch(
			/^\/properties\/a\/type is "bogus"/u,
		)
		expect(schemaShapeFault({ required: "a" })).toBe("/required is not a list of property names.")
		expect(schemaShapeFault({ minLength: "x" })).toBe(
			"/minLength is not a whole number of 0 or more.",
		)
		expect(schemaShapeFault({ anyOf: [{ type: "string" }, { pattern: "(" }] })).toBe(
			"/anyOf/1/pattern is not a regular expression.",
		)
		expect(schemaShapeFault({ items: 3 })).toBe(
			"/items is not a schema: a schema is an object or a boolean.",
		)
	})

	it("takes the schemas real tools and older drafts write", () => {
		const schemas: ReadonlyArray<Json> = [
			{},
			{ type: ["string", "null"], maxLength: 10 },
			{ type: "object", properties: { a: true }, required: ["a"], additionalProperties: false },
			{ type: "array", items: [{ type: "string" }, { type: "integer" }] },
			{ type: "number", minimum: 0, exclusiveMinimum: true },
			{ $defs: { n: { type: "integer" } }, $ref: "#/$defs/n", "x-vendor": { anything: 1 } },
		]
		for (const schema of schemas) {
			expect(schemaShapeFault(schema)).toBeNull()
		}
	})

	it("makes schemaFault refuse a schema the validator would compile", () => {
		expect(schemaFault({ type: "bogus" })).toMatch(/^\/type is "bogus"/u)
		expect(schemaFault({ type: "object" })).toBeNull()
	})
})
