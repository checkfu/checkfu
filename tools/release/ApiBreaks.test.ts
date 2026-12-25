import { expect, it } from "vitest"
import { apiBreaks } from "./ApiBreaks.ts"
import type { JsonObject } from "./ApiBreaks.ts"
import { parseNote, saysBreaking } from "./ReleaseNotes.ts"

const text = { type: "string" }
const body = (schema: JsonObject) => ({ content: { "application/json": { schema } } })
const object = (properties: JsonObject, required: ReadonlyArray<string> = []) => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
})
const tool = (type: string, extra: Readonly<Record<string, JsonObject>> = {}) =>
	object({ type: { type: "string", enum: [type] }, ...extra }, ["type"])

const document = (input: {
	readonly request?: JsonObject
	readonly answer?: JsonObject
	readonly parameters?: ReadonlyArray<JsonObject>
	readonly thing?: JsonObject
}) => ({
	paths: {
		"/v1/things": {
			post: {
				parameters: input.parameters ?? [],
				requestBody: body(input.request ?? object({})),
				responses: { "200": body(input.answer ?? object({})), "404": body(object({})) },
			},
		},
	},
	components: { schemas: { Thing: input.thing ?? object({}) } },
})

it("names what a caller loses", () => {
	const before = document({
		request: object({
			name: text,
			note: text,
			mode: { type: "string", enum: ["fast", "slow"] },
			tools: {
				type: "array",
				items: { anyOf: [tool("shell"), tool("web", { site: text }), { type: "string" }] },
			},
		}),
		answer: object({ thing: { $ref: "#/components/schemas/Thing" } }, ["thing"]),
		thing: object({ id: text, old: text }, ["id", "old"]),
		parameters: [{ name: "page", schema: text }],
	})
	const after = document({
		request: object(
			{
				name: text,
				mode: { type: "string", enum: ["fast"] },
				tools: { type: "array", items: { anyOf: [tool("web"), { type: "string" }] } },
			},
			["name"],
		),
		answer: object({ thing: { $ref: "#/components/schemas/Thing" } }, ["thing"]),
		thing: object({ id: text }),
		parameters: [{ name: "scope", required: true, schema: text }],
	})
	expect(apiBreaks(before, after)).toEqual([
		"POST /v1/things parameter page is gone",
		"POST /v1/things parameter scope is now required",
		"POST /v1/things request.note is gone",
		'POST /v1/things request.mode no longer takes "slow"',
		"POST /v1/things request.tools[] no longer takes type=shell",
		"POST /v1/things request.tools[].site is gone",
		"POST /v1/things request.name is now required",
		"POST /v1/things 200.thing.id may be missing",
		"POST /v1/things 200.thing.old is gone",
	])
	expect(apiBreaks(before, { ...after, paths: {} })).toEqual(["POST /v1/things is gone"])
})

it("names an event that is no longer sent, and a value whose type changed", () => {
	const integer = { type: "integer" }
	const before = document({
		request: object({ count: { type: "number" }, name: { anyOf: [text, { type: "null" }] } }),
		answer: object({
			event: { anyOf: [tool("started"), tool("ended")] },
			cost: integer,
			title: text,
		}),
	})
	const after = document({
		request: object({ count: integer, name: text }),
		answer: object({
			event: { anyOf: [tool("started"), tool("stopped")] },
			cost: text,
			title: { anyOf: [text, { type: "null" }] },
		}),
	})
	expect(apiBreaks(before, after)).toEqual([
		"POST /v1/things request.count no longer takes number",
		"POST /v1/things request.name no longer takes null",
		"POST /v1/things 200.event no longer sends type=ended",
		"POST /v1/things 200.cost may now be string",
		"POST /v1/things 200.title may now be null",
	])
})

it("takes a wider request and a narrower answer for no break", () => {
	const number = { type: "number" }
	const integer = { type: "integer" }
	const nullable = { anyOf: [text, { type: "null" }] }
	const before = document({
		request: object({ count: integer, name: text, any: text }),
		answer: object({ count: number, name: nullable, any: {} }),
	})
	const after = document({
		request: object({ count: number, name: nullable, any: {} }),
		answer: object({ count: integer, name: text, any: text }),
	})
	expect(apiBreaks(before, after)).toEqual([])
})

it("takes additions, and a value an answer stops sending, for no break", () => {
	const status = (values: ReadonlyArray<string>) => ({ type: "string", enum: values })
	const before = document({
		request: object({ tool: tool("web") }),
		answer: object({ status: status(["old", "new"]) }),
	})
	const after = document({
		request: object({
			tool: { anyOf: [tool("web", { site: text }), tool("shell")] },
			note: text,
		}),
		answer: object({ status: status(["new"]), extra: text }, ["extra"]),
		parameters: [{ name: "page", schema: text }],
	})
	expect(apiBreaks(before, after)).toEqual([])
})

it("asks a breaking change's note for a line that says what to do", () => {
	const note = (line: string) =>
		parseNote("a.md", `# Title\n\nText.\n\n${line}\n\nConfig changes: none\n`)
	expect(saysBreaking([note("More.")])).toBe(false)
	expect(saysBreaking([note("More."), note("Breaking: send `name`.")])).toBe(true)
})
