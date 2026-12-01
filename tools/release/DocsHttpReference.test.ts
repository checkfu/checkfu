import { readFileSync } from "node:fs"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
const parameter = Schema.Struct({
	name: Schema.String,
	in: Schema.String,
	required: Schema.optionalKey(Schema.Boolean),
	schema: Schema.optionalKey(
		Schema.Struct({
			description: Schema.optionalKey(Schema.String),
			pattern: Schema.optionalKey(Schema.String),
		}),
	),
})
const operation = Schema.Struct({ parameters: Schema.optionalKey(Schema.Array(parameter)) })
const { paths } = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			paths: Schema.Record(Schema.String, Schema.Record(Schema.String, operation)),
		}),
	),
)(read("openapi.json"))

const http = read("apps/docs/reference/http-api.mdx")
const error = read("apps/docs/reference/errors.mdx")
const alphabetical = (left: string, right: string) => left.localeCompare(right)

const keysIn = (source: string) =>
	[...source.matchAll(/^\|\s*`([A-Z]+)`\s*\|\s*`(\/v1\/[^`]+)`\s*\|\s*(Required|Optional)\s*\|/gmu)]
		.map(([, method, path, required]) => `${method} ${path} ${required}`)
		.sort(alphabetical)
const codesIn = (source: string) =>
	[...source.matchAll(/^\|\s*`([a-z_]+)`\s*\|\s*`[0-9]{3}`/gmu)]
		.flatMap(([, code]) => (code === undefined ? [] : [code]))
		.sort(alphabetical)

it("documents every method accepting an idempotency key with its requiredness", () => {
	const expected = Object.entries(paths)
		.flatMap(([path, operations]) =>
			Object.entries(operations).flatMap(([method, { parameters }]) =>
				(parameters ?? []).flatMap(({ name, in: location, required }) =>
					location === "header" && name.toLowerCase() === "idempotency-key"
						? [`${method.toUpperCase()} ${path} ${required === true ? "Required" : "Optional"}`]
						: [],
				),
			),
		)
		.sort(alphabetical)
	expect(keysIn(http)).toEqual(expected)
	expect(keysIn(http.replace("`/v1/automations`", "`/v1/oops`"))).not.toEqual(expected)
	expect(keysIn(http.replace("Required", "Optional"))).not.toEqual(expected)
	expect(keysIn(http + "\n| `PUT` | `/v1/extra` | Optional |\n")).not.toEqual(expected)
})

it("documents every registered public error code", () => {
	const expected = Object.values(ERROR_CODES).sort(alphabetical)
	expect(codesIn(error)).toEqual(expected)
	expect(codesIn(error.replace("machine_credential_invalid", "undefined_code"))).not.toEqual(
		expected,
	)
})

it("explains the default and continuation for Session resource lists", () => {
	const path = "/v1/sessions/{session_id}/resources"
	const query = paths[path]?.get?.parameters?.filter(({ in: location }) => location === "query")
	expect(query?.map(({ name }) => name).sort(alphabetical)).toEqual(["limit", "page"])
	const limit = query?.find(({ name }) => name === "limit")?.schema
	expect(limit?.description).toContain("Omit to return all remaining resources.")
	const guidance = http.split("\n").find((line) => line.startsWith(`\`GET ${path}\``))
	const bound = guidance?.match(/a `limit` from (\d+) to (\d+)\./u)
	if (bound === undefined || bound === null || limit?.pattern === undefined) {
		throw new Error("Documented Session resource bounds or API validation pattern missing.")
	}
	const minimum = Number(bound[1])
	const maximum = Number(bound[2])
	const accepted = new RegExp(limit.pattern, "u")
	expect(limit.description).toContain(`(${minimum}–${maximum})`)
	expect(accepted.test(String(minimum - 1))).toBe(false)
	expect(accepted.test(String(minimum))).toBe(true)
	expect(accepted.test(String(maximum))).toBe(true)
	expect(accepted.test(String(maximum + 1))).toBe(false)
	expect(guidance).toContain("Omit `limit` to return all remaining resources.")
	expect(guidance).toContain("pass it unchanged as `page`")
})
