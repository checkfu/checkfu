import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { evaluateTransform, normalizeJsonValue } from "../src/Transform.ts"

const Key = Schema.String.check(Schema.isPattern(/^[a-z]{1,8}$/u))
const Fields = Schema.Record(Key, Schema.Json)
const Nested = Schema.Record(Key, Fields)

describe("--transform", () => {
	it.prop(
		"evaluates any expression on any JSON value without throwing",
		[Schema.Json, Schema.String],
		([value, expression]) => {
			const result = evaluateTransform(value, expression)
			expect(result === undefined || JSON.stringify(result) !== undefined).toBe(true)
		},
	)

	it.prop("a key selects that field", [Fields, Schema.Int], ([fields, pick]) => {
		const keys = Object.keys(fields)
		if (keys.length === 0) {
			return
		}
		const key = keys[Math.abs(pick) % keys.length] ?? ""
		expect(evaluateTransform(fields, key)).toEqual(normalizeJsonValue(fields[key]))
		expect(evaluateTransform(fields, ` ${key} `)).toEqual(normalizeJsonValue(fields[key]))
	})

	it.prop(
		"a dotted path selects one level at a time",
		[Nested, Schema.Int, Schema.Int],
		([nested, first, second]) => {
			const outer = Object.keys(nested)
			const key = outer[Math.abs(first) % Math.max(outer.length, 1)]
			if (key === undefined) {
				return
			}
			const inner = Object.keys(nested[key] ?? {})
			const field = inner[Math.abs(second) % Math.max(inner.length, 1)] ?? "missing"
			expect(evaluateTransform(nested, `${key}.${field}`)).toEqual(
				evaluateTransform(evaluateTransform(nested, key), field),
			)
			expect(evaluateTransform(nested, ` ${key} . ${field} `)).toEqual(
				evaluateTransform(nested, `${key}.${field}`),
			)
		},
	)

	it.prop(
		"# counts an array and a negative index counts from its end",
		[Schema.Array(Schema.Json), Schema.Int],
		([items, at]) => {
			expect(evaluateTransform(items, "#")).toBe(items.length)
			if (items.length === 0) {
				return
			}
			const index = Math.abs(at) % items.length
			expect(evaluateTransform(items, String(index))).toEqual(normalizeJsonValue(items[index]))
			expect(evaluateTransform(items, String(index - items.length))).toEqual(
				normalizeJsonValue(items[index]),
			)
		},
	)

	it.prop(
		"a segment other than an integer or # selects nothing from an array",
		[Schema.NonEmptyArray(Schema.Json), Schema.String],
		([items, segment]) => {
			const trimmed = segment.trim()
			if (
				/^-?\d+$/u.test(trimmed) ||
				trimmed === "#" ||
				trimmed === "" ||
				/[.{}[\]"'\\]/u.test(segment)
			) {
				return
			}
			expect(evaluateTransform(items, segment)).toBeUndefined()
			expect(evaluateTransform(items, `+${items.length - 1}`)).toBeUndefined()
		},
	)

	it.prop("a pick builds an object of the fields it names", [Fields], ([fields]) => {
		const keys = Object.keys(fields)
		if (keys.length === 0) {
			return
		}
		const picked = evaluateTransform(fields, `{${keys.join(",")},renamed:${keys[0]}}`)
		expect(picked).toEqual({
			...(normalizeJsonValue(fields) as object),
			renamed: normalizeJsonValue(fields[keys[0] ?? ""]),
		})
	})
})
