import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { OpenApiOperation, OpenApiParameter } from "@checkfu/sdk/Schemas"
import { OpenApiOperation as OperationSchema } from "@checkfu/sdk/Schemas"
import { compile } from "@earendil-works/pi-schema"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { buildRequest, OPENAPI_USER_AGENT, requestOf } from "@checkfu/pi/openapi"
import { importOpenApi } from "../src/OpenApi/OpenApiImport.ts"

const BASE = "https://api.example.com/v1"
const OK = { "200": { description: "ok" } }

const document = (paths: Schema.JsonObject, components?: Schema.JsonObject, openapi = "3.1.0") => ({
	openapi,
	info: { title: "Test", version: "1" },
	paths,
	...(components === undefined ? {} : { components }),
})

const parameter = (
	name: string,
	location: OpenApiParameter["in"],
	overrides: Partial<OpenApiParameter> = {},
): OpenApiParameter => ({
	name,
	in: location,
	required: location === "path",
	style: location === "query" ? "form" : "simple",
	explode: location === "query",
	...overrides,
})

const operation = (overrides: Partial<OpenApiOperation> = {}): OpenApiOperation => ({
	name: "tool",
	description: "",
	method: "get",
	path: "/items/{id}",
	parameters: [parameter("id", "path")],
	input_schema: { type: "object" },
	...overrides,
})

const reasonOf = <A, E extends { readonly reason: string }>(effect: Effect.Effect<A, E>) =>
	Effect.map(Effect.flip(effect), (error) => error.reason)

const isOperation = Schema.is(OperationSchema)

describe("importOpenApi", () => {
	it.effect("imports a declared standalone Path Item and preserves its request constraints", () =>
		Effect.gen(function* () {
			const source = `get:
  operationId: readStatus
  parameters:
    - name: status
      in: query
      required: true
      schema: { type: string }
  responses:
    "200": { description: ok }
`
			const { operations, base_url } = yield* importOpenApi(
				source,
				{ operations: ["readStatus"], path_item: { path: "/status", openapi: "3.0.3" } },
				{ base_url: BASE },
			)
			expect(base_url).toBe(BASE)
			expect(operations).toMatchObject([
				{
					method: "get",
					path: "/status",
					input_schema: {
						properties: { query: { required: ["status"] } },
					},
				},
			])
			expect(yield* reasonOf(importOpenApi(source))).toBe("not_json")
		}),
	)

	it.effect("omits explicitly selected optional query inputs and refuses a required omission", () =>
		Effect.gen(function* () {
			const paths = (required: boolean) =>
				document({
					"/status": {
						get: {
							operationId: "readStatus",
							parameters: [
								{ ...parameter("legacy", "query", { required }), schema: { type: "string" } },
							],
							responses: OK,
						},
					},
				})
			const selection = { operations: ["readStatus"], omit_query_parameters: ["legacy"] }
			const optional = yield* importOpenApi(paths(false), selection)
			expect(optional.operations[0]?.parameters).toEqual([])
			const untouched = yield* importOpenApi(paths(false), { operations: ["readStatus"] })
			expect(untouched.operations[0]?.parameters.map(({ name }) => name)).toEqual(["legacy"])
			const refused = yield* importOpenApi(paths(true), selection)
			expect(refused.operations).toEqual([])
			expect(refused.skipped[0]?.reason).toContain("required query parameter")
		}),
	)

	it.effect("imports a selected local operation without following unrelated references", () =>
		Effect.gen(function* () {
			const external = { $ref: "https://records.example.com/schema.json" }
			const response = (schema: Schema.JsonObject) => ({
				description: "Record",
				content: { "application/json": { schema } },
			})
			const source = document(
				{
					"/records": {
						get: {
							operationId: "listRecords",
							responses: {
								"200": response({ type: "object" }),
								"404": response(external),
							},
						},
					},
					"/remote-response": {
						get: {
							operationId: "remoteResponse",
							responses: { "200": response({ $ref: "#/components/schemas/Remote" }) },
						},
					},
					"/remote-input": {
						post: {
							operationId: "remoteInput",
							requestBody: {
								required: true,
								content: { "application/json": { schema: external } },
							},
							responses: OK,
						},
					},
				},
				{ schemas: { Remote: external } },
			)
			expect(yield* reasonOf(importOpenApi(source))).toBe("remote_reference")
			const safe = yield* importOpenApi(source, { operations: ["listRecords"] })
			expect(safe.operations).toMatchObject([
				{
					name: "listRecords",
					path: "/records",
					output_schema: { type: "object" },
				},
			])
			for (const name of ["remoteResponse", "remoteInput"]) {
				expect(yield* reasonOf(importOpenApi(source, { operations: [name] }))).toBe(
					"remote_reference",
				)
			}
		}),
	)

	it.effect("imports a bounded Swagger document with its original request constraints", () =>
		Effect.gen(function* () {
			const source = {
				swagger: "2.0",
				info: { title: "Records", version: "1" },
				host: "records.example.com",
				schemes: ["https"],
				basePath: "/api/v2",
				paths: {
					"/records/{id}": {
						get: {
							operationId: "getRecord",
							parameters: [
								{ name: "id", in: "path", type: "string", required: true },
								{ name: "view", in: "query", type: "string", enum: ["compact"] },
							],
							responses: {
								"200": { description: "Record", schema: { $ref: "#/definitions/Record" } },
							},
						},
					},
				},
				definitions: { Record: { type: "object", properties: { id: { type: "string" } } } },
			}
			const imported = yield* importOpenApi(source, { operations: ["getRecord"] })
			expect(imported.base_url).toBe("https://records.example.com/api/v2")
			expect(imported.operations).toMatchObject([
				{
					name: "getRecord",
					method: "get",
					path: "/records/{id}",
					parameters: [
						{ name: "id", in: "path", required: true },
						{ name: "view", in: "query", required: false },
					],
					input_schema: {
						required: ["path"],
						properties: {
							path: { required: ["id"] },
							query: { properties: { view: { enum: ["compact"] } } },
						},
					},
					output_schema: { $ref: "#/$defs/Record" },
				},
			])
			expect(source.swagger).toBe("2.0")
			const external = {
				...source,
				definitions: { Record: { $ref: "https://records.example.com/record.json" } },
			}
			expect(yield* reasonOf(importOpenApi(external))).toBe("remote_reference")
		}),
	)

	it.effect("compiles YAML into the same operations as JSON", () =>
		Effect.gen(function* () {
			const yaml = `openapi: 3.1.0
info: { title: Test, version: "1" }
servers: [{ url: "${BASE}" }]
paths:
  /items:
    get:
      operationId: listItems
      responses:
        "200": { description: ok }
`
			const source = {
				...document({ "/items": { get: { operationId: "listItems", responses: OK } } }),
				servers: [{ url: BASE }],
			}
			expect(yield* importOpenApi(yaml)).toEqual(yield* importOpenApi(source))
			expect(yield* reasonOf(importOpenApi(yaml, undefined, { maxDocumentLength: 50 }))).toBe(
				"too_large",
			)
			expect(yield* reasonOf(importOpenApi(yaml, undefined, { maxDepth: 2 }))).toBe("too_deep")
		}),
	)

	it.effect("refuses YAML aliases, duplicate keys and external references", () =>
		Effect.gen(function* () {
			const start = 'openapi: 3.1.0\ninfo: { title: Test, version: "1" }\n'
			expect(yield* reasonOf(importOpenApi(`${start}paths: &routes {}\nx-example: *routes`))).toBe(
				"not_json",
			)
			expect(yield* reasonOf(importOpenApi(`${start}paths: {}\npaths: {}`))).toBe("not_json")
			expect(
				yield* reasonOf(
					importOpenApi(
						`${start}paths:\n  /items:\n    $ref: https://elsewhere.example.com/path.yaml`,
					),
				),
			).toBe("remote_reference")
		}),
	)

	it.effect(
		"names operations from their ids, falls back to method and path, and settles collisions",
		() =>
			Effect.gen(function* () {
				const read = yield* importOpenApi(
					document({
						"/items": {
							get: { operationId: "listItems", responses: OK },
							post: { operationId: "list-items", responses: OK },
						},
						"/items/{id}": { delete: { responses: OK } },
					}),
				)
				const names = read.operations.map((entry) => entry.name)
				expect(names[0]).toBe("listItems")
				expect(names[1]).toBe("list_items")
				expect(names[2]).toBe("delete_items_id")
				expect(read.operations.every(isOperation)).toBe(true)
			}),
	)

	it.effect("keeps only the operations include chooses, by name or by tag", () =>
		Effect.gen(function* () {
			const doc = document({
				"/a": { get: { operationId: "a", tags: ["reads"], responses: OK } },
				"/b": { post: { operationId: "b", responses: OK } },
				"/c": { put: { operationId: "c", responses: OK } },
			})
			const byTag = yield* importOpenApi(doc, { tags: ["reads"] })
			expect(byTag.operations.map((entry) => entry.name)).toEqual(["a"])
			const byName = yield* importOpenApi(doc, { operations: ["c"] })
			expect(byName.operations.map((entry) => entry.name)).toEqual(["c"])
		}),
	)

	it.effect(
		"keeps an operation usable when its JSON success responses have different schemas",
		() =>
			Effect.gen(function* () {
				const imported = yield* importOpenApi(
					document({
						"/report": {
							post: {
								operationId: "startReport",
								responses: {
									"200": {
										description: "Report",
										content: { "application/json": { schema: { type: "object" } } },
									},
									"202": {
										description: "Job number",
										content: { "application/json": { schema: { type: "integer" } } },
									},
								},
							},
						},
					}),
				)
				expect(imported.skipped).toEqual([])
				expect(imported.operations.map(({ name, output_schema }) => [name, output_schema])).toEqual(
					[["startReport", undefined]],
				)
			}),
	)

	it.effect("bounds reachable definitions and repeated compiled schemas", () =>
		Effect.gen(function* () {
			const response = (name: string) => ({
				"200": {
					content: { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } },
				},
			})
			const large = { type: "string", enum: ["value".repeat(60)] }
			const source = document(
				{
					"/a": { get: { operationId: "a", responses: response("Shared") } },
					"/b": { get: { operationId: "b", responses: response("Shared") } },
					"/c": { get: { operationId: "c", responses: response("Pair") } },
					"/write": {
						post: {
							operationId: "write",
							responses: OK,
							requestBody: {
								content: { "application/json": { schema: { $ref: "#/components/schemas/Pair" } } },
							},
						},
					},
				},
				{
					schemas: {
						Shared: large,
						Pair: {
							allOf: [
								{ $ref: "#/components/schemas/Shared" },
								{ $ref: "#/components/schemas/Other" },
							],
						},
						Other: { type: "string" },
					},
				},
			)
			const one = yield* importOpenApi(source, { operations: ["a"] }, { maxDefinitionsPerTool: 1 })
			const length = JSON.stringify(one.operations).length
			expect(
				(yield* importOpenApi(source, { operations: ["a"] }, { maxCompiledLength: length }))
					.operations,
			).toEqual(one.operations)
			expect(
				yield* reasonOf(
					importOpenApi(source, { operations: ["a", "b"] }, { maxCompiledLength: length }),
				),
			).toBe("compiled_too_large")
			expect(
				yield* reasonOf(importOpenApi(source, { operations: ["c"] }, { maxDefinitionsPerTool: 2 })),
			).toBe("too_many_definitions")
			const omitted = yield* importOpenApi(
				source,
				{ operations: ["a", "c"], response_schemas: false },
				{ maxDefinitionsPerTool: 2 },
			)
			expect(omitted.operations.map(({ name, output_schema }) => [name, output_schema])).toEqual([
				["a", undefined],
				["c", undefined],
			])
			expect(omitted.operations[0]?.input_schema).toEqual(one.operations[0]?.input_schema)
			expect(
				yield* reasonOf(
					importOpenApi(
						source,
						{ operations: ["write"], response_schemas: false },
						{
							maxDefinitionsPerTool: 2,
						},
					),
				),
			).toBe("too_many_definitions")
		}),
	)

	it.effect("skips invalid literal paths and object-only schemas on simple parameters", () =>
		Effect.gen(function* () {
			const source = document(
				{
					"/items/{id}": {
						get: {
							parameters: [
								{ ...parameter("id", "path"), schema: { $ref: "#/components/schemas/Filter" } },
							],
							responses: OK,
						},
					},
					"/search": {
						get: {
							parameters: [
								{
									name: "filter",
									in: "header",
									schema: { anyOf: [{ $ref: "#/components/schemas/Filter" }, { type: "object" }] },
								},
							],
							responses: OK,
						},
					},
					"/items//current": { get: { responses: OK } },
				},
				{ schemas: { Filter: { type: "object" } } },
			)
			const read = yield* importOpenApi(source)
			expect(read.operations).toEqual([])
			expect(read.skipped).toEqual([
				expect.objectContaining({
					path: "/items/{id}",
					reason: expect.stringContaining("takes an object"),
				}),
				expect.objectContaining({
					path: "/search",
					reason: expect.stringContaining("takes an object"),
				}),
				expect.objectContaining({
					path: "/items//current",
					reason: expect.stringContaining("invalid segment"),
				}),
			])
		}),
	)

	it.effect("refuses documents it cannot read", () =>
		Effect.gen(function* () {
			expect(yield* reasonOf(importOpenApi({ swagger: "1.2", paths: {} }))).toBe(
				"unsupported_version",
			)
			expect(yield* reasonOf(importOpenApi("not json"))).toBe("not_json")
			expect(
				yield* reasonOf(
					importOpenApi(
						document({
							"/a": {
								get: {
									responses: OK,
									parameters: [{ $ref: "https://elsewhere.example.com/p.json" }],
								},
							},
						}),
					),
				),
			).toBe("remote_reference")
		}),
	)

	it.effect("fails closed past the operation limit and points at include", () =>
		Effect.gen(function* () {
			const paths = Object.fromEntries(
				Array.from({ length: 5 }, (_, index) => [`/p${index}`, { get: { responses: OK } }]),
			)
			const error = yield* Effect.flip(
				importOpenApi(document(paths), undefined, { maxOperations: 4 }),
			)
			expect(error.reason).toBe("too_many_operations")
			expect(error.message).toContain("include")
		}),
	)

	it.effect("does not count operations on an incompatible implicit base", () =>
		Effect.gen(function* () {
			const read = yield* importOpenApi(
				{
					...document({
						"/other": {
							servers: [{ url: `${BASE}/different` }],
							get: { operationId: "other", responses: OK },
						},
						"/root": { get: { operationId: "root", responses: OK } },
					}),
					servers: [{ url: BASE }],
				},
				undefined,
				{ maxOperations: 1 },
			)
			expect(read.operations.map(({ name }) => name)).toEqual(["root"])
			expect(read.skipped.map(({ path }) => path)).toEqual(["/other"])
		}),
	)

	it.effect(
		"counts only callable operations, regardless of whether a skipped operation comes first",
		() =>
			Effect.gen(function* () {
				const valid = { get: { responses: OK, operationId: "listItems" } }
				const unsupported = {
					get: {
						responses: OK,
						operationId: "objectHeader",
						parameters: [
							{ in: "header", name: "X-Filter", required: true, schema: { type: "object" } },
						],
					},
				}
				const cookie = {
					get: { responses: OK, parameters: [{ in: "cookie", name: "one", required: true }] },
				}
				for (const paths of [
					{ "/one": valid, "/unsupported": unsupported },
					{ "/unsupported": unsupported, "/one": valid },
				]) {
					const imported = yield* importOpenApi(document(paths), undefined, { maxOperations: 1 })
					expect(imported.operations.map(({ name }) => name)).toEqual(["listItems"])
					expect(imported.skipped.map(({ path }) => path)).toEqual(["/unsupported"])
				}
				const early = yield* importOpenApi(
					document({ "/one": valid, "/cookie": cookie }),
					undefined,
					{
						maxOperations: 1,
					},
				)
				expect(early.operations).toHaveLength(1)
				expect(early.skipped.map(({ path }) => path)).toEqual(["/cookie"])
				const included = yield* importOpenApi(
					document({ "/one": valid, "/extra": { get: { responses: OK, operationId: "other" } } }),
					{ operations: ["listItems"] },
					{ maxOperations: 1 },
				)
				expect(included.operations).toHaveLength(1)
				expect(included.skipped).toEqual([])
			}),
	)

	it.effect("lets 256 callable operations coexist with a late skip under the default limit", () =>
		Effect.gen(function* () {
			const entries = Object.fromEntries(
				Array.from({ length: 256 }, (_, index) => [`/entry-${index}`, { get: { responses: OK } }]),
			)
			const skipped = {
				"/invalid": {
					get: {
						responses: OK,
						parameters: [
							{ in: "header", name: "X-Filter", required: true, schema: { type: "object" } },
						],
					},
				},
			}
			for (const paths of [
				{ ...entries, ...skipped },
				{ ...skipped, ...entries },
			]) {
				const imported = yield* importOpenApi(document(paths))
				expect(imported.operations).toHaveLength(256)
				expect(imported.skipped.map(({ path }) => path)).toEqual(["/invalid"])
			}
			const tooMany = yield* Effect.flip(
				importOpenApi(
					document({
						...entries,
						"/last": { get: { responses: OK } },
					}),
				),
			)
			expect(tooMany.reason).toBe("too_many_operations")
		}),
	)

	it.effect("never offers a parameter that carries a credential", () =>
		Effect.gen(function* () {
			const read = yield* importOpenApi(
				document(
					{
						"/a": {
							get: {
								responses: OK,
								parameters: [
									{ name: "Authorization", in: "header", schema: { type: "string" } },
									{ name: "X-Api-Key", in: "header", schema: { type: "string" } },
									{ name: "api_key", in: "query", schema: { type: "string" } },
									{ name: "Cookie", in: "header", schema: { type: "string" } },
									{ name: "limit", in: "query", schema: { type: "integer" } },
								],
							},
						},
					},
					{
						securitySchemes: {
							header: { type: "apiKey", in: "header", name: "X-Api-Key" },
							query: { type: "apiKey", in: "query", name: "api_key" },
						},
					},
				),
			)
			expect(read.operations[0]?.parameters.map((entry) => entry.name)).toEqual(["limit"])
		}),
	)

	it.effect("skips unresolved input references and keeps the valid sibling contract", () =>
		Effect.gen(function* () {
			const ref = (kind: string, name: string) => ({ $ref: `#/components/${kind}/${name}` })
			const chain = (kind: string, name: string, hops: number, target: Schema.JsonObject) => ({
				...Object.fromEntries(
					Array.from({ length: hops - 1 }, (_, index) => [
						`${name}${index}`,
						ref(kind, `${name}${index + 1}`),
					]),
				),
				[`${name}${hops - 1}`]: target,
			})
			const region = { name: "region", in: "query", required: true, schema: { type: "string" } }
			const body = {
				required: true,
				content: { "application/json": { schema: { type: "object" } } },
			}
			const source = document(
				{
					"/valid": {
						parameters: [ref("parameters", "Short0"), ref("parameters", "Optional")],
						post: {
							operationId: "valid",
							requestBody: ref("requestBodies", "Short0"),
							responses: OK,
						},
					},
					"/long-parameter": {
						parameters: [ref("parameters", "Long0")],
						post: {
							operationId: "longParameter",
							parameters: [region],
							responses: OK,
						},
					},
					"/long-body": { post: { requestBody: ref("requestBodies", "Long0"), responses: OK } },
					"/cyclic-parameter": {
						get: { parameters: [ref("parameters", "CycleA")], responses: OK },
					},
					"/dangling-body": {
						post: {
							operationId: "danglingBody",
							requestBody: ref("requestBodies", "Missing"),
							responses: OK,
						},
					},
					"/invalid-reference": {
						post: { requestBody: ref("requestBodies", "Invalid"), responses: OK },
					},
					"/wrong-parameter-kind": {
						get: { parameters: [ref("schemas", "Value")], responses: OK },
					},
					"/wrong-body-kind": {
						post: { requestBody: ref("schemas", "Value"), responses: OK },
					},
					"/plain": { post: { operationId: "plain", responses: OK } },
				},
				{
					parameters: {
						...chain("parameters", "Short", 8, region),
						...chain("parameters", "Long", 9, region),
						Optional: { ...region, name: "sort", required: false },
						CycleA: ref("parameters", "CycleB"),
						CycleB: ref("parameters", "CycleA"),
					},
					requestBodies: {
						...chain("requestBodies", "Short", 8, body),
						...chain("requestBodies", "Long", 9, body),
						Invalid: { $ref: 1 },
					},
					schemas: { Value: { type: "object" } },
				},
			)
			const { operations, skipped } = yield* importOpenApi(source, undefined, { maxOperations: 2 })
			expect(operations.map(({ name }) => name)).toEqual(["valid", "plain"])
			const parameterReason = "A parameter reference could not be resolved."
			const bodyReason = "The request body reference could not be resolved."
			expect(skipped).toEqual([
				{ method: "post", path: "/long-parameter", reason: parameterReason },
				{ method: "post", path: "/long-body", reason: bodyReason },
				{ method: "get", path: "/cyclic-parameter", reason: parameterReason },
				{ method: "post", path: "/dangling-body", reason: bodyReason },
				{ method: "post", path: "/invalid-reference", reason: bodyReason },
				{ method: "get", path: "/wrong-parameter-kind", reason: parameterReason },
				{ method: "post", path: "/wrong-body-kind", reason: bodyReason },
			])
			const [valid, plain] = operations
			assert.ok(valid && plain)
			expect(valid.parameters.map(({ name, required }) => [name, required])).toEqual([
				["region", true],
				["sort", false],
			])
			expect(valid.input_schema["required"]).toEqual(["query", "body"])
			expect(yield* reasonOf(buildRequest(valid, { body: {} }, BASE))).toBe("missing_argument")
			expect(yield* reasonOf(buildRequest(valid, { query: { region: "north" } }, BASE))).toBe(
				"missing_argument",
			)
			const request = yield* buildRequest(valid, { query: { region: "north" }, body: {} }, BASE)
			expect(request.url).toBe(`${BASE}/valid?region=north`)
			expect((yield* buildRequest(plain, {}, BASE)).url).toBe(`${BASE}/plain`)

			const isolated = yield* importOpenApi(source, { operations: ["longParameter"] })
			expect(isolated.operations).toEqual([])
			expect(isolated.skipped).toEqual([skipped[0]])
			const mixed = yield* importOpenApi(source, { operations: ["danglingBody", "plain"] })
			expect(mixed.operations.map(({ name }) => name)).toEqual(["plain"])
			expect(mixed.skipped).toEqual([skipped[3]])
		}),
	)

	it.effect("skips an operation it could not call, and says why", () =>
		Effect.gen(function* () {
			const read = yield* importOpenApi(
				document({
					"/upload": {
						post: {
							responses: OK,
							requestBody: {
								required: true,
								content: { "multipart/form-data": { schema: { type: "object" } } },
							},
						},
					},
					"/ok": { get: { responses: OK } },
				}),
			)
			expect(read.operations.map((entry) => entry.name)).toEqual(["get_ok"])
			expect(read.skipped).toEqual([
				{ method: "post", path: "/upload", reason: "The request body is not JSON." },
			])
		}),
	)

	for (const [label, name, referenced] of [
		["inline", "x-region", false],
		["referenced", "x-region", true],
		["with the same spelling", "X-Region", false],
	] as const) {
		it.effect(`applies header inheritance ${label}`, () =>
			Effect.gen(function* () {
				const inherited = {
					name: "X-Region",
					in: "header",
					required: true,
					schema: { type: "integer" },
				}
				const override = {
					name,
					in: "header",
					required: false,
					description: "Region for this operation.",
					schema: { type: "string", enum: ["eu"] },
				}
				const input = document(
					{
						"/items": {
							parameters: [referenced ? { $ref: "#/components/parameters/Inherited" } : inherited],
							get: {
								responses: OK,
								parameters: [referenced ? { $ref: "#/components/parameters/Override" } : override],
							},
						},
					},
					{ parameters: { Inherited: inherited, Override: override } },
				)
				const read = yield* importOpenApi(input)
				const [compiled] = read.operations
				expect(compiled!.parameters).toEqual([parameter(name, "header")])
				expect(compiled!.input_schema).toMatchObject({
					properties: {
						headers: {
							properties: { [name]: { ...override.schema, description: override.description } },
						},
					},
				})
				const validate = compile(compiled!.input_schema)
				const args = { headers: { [name]: "eu" } }
				expect(validate.check({})).toBe(true)
				expect(validate.check(args)).toBe(true)
				expect(validate.check({ headers: { [name]: 1 } })).toBe(false)
				expect(requestOf(yield* buildRequest(compiled!, {}, BASE), []).headers.has(name)).toBe(
					false,
				)
				expect(requestOf(yield* buildRequest(compiled!, args, BASE), []).headers.get(name)).toBe(
					"eu",
				)
				expect(yield* importOpenApi(input)).toEqual(read)
			}),
		)
	}

	it.effect("reports ambiguous header inheritance within either parameter list", () =>
		Effect.gen(function* () {
			const region = { name: "X-Region", in: "header", schema: { type: "string" } }
			const duplicate = [region, { $ref: "#/components/parameters/Region" }]
			const skipped = 'The header parameter "x-region" is declared more than once.'
			const read = yield* importOpenApi(
				document(
					{
						"/path": {
							parameters: duplicate,
							get: { responses: OK },
							post: { responses: OK, parameters: [region] },
						},
						"/operation": {
							parameters: [region],
							get: { responses: OK, parameters: duplicate },
							post: { responses: OK, parameters: [region] },
						},
					},
					{ parameters: { Region: { ...region, name: "x-region" } } },
				),
			)
			expect(read.operations.map(({ name }) => name)).toEqual(["post_operation"])
			expect(read.skipped).toEqual([
				{ method: "get", path: "/path", reason: skipped },
				{ method: "post", path: "/path", reason: skipped },
				{ method: "get", path: "/operation", reason: skipped },
			])
		}),
	)

	it.effect(
		"keeps exclusions and other parameter locations independent of header inheritance",
		() =>
			Effect.gen(function* () {
				const headers = (names: ReadonlyArray<string>) =>
					names.map((name) => ({ name, in: "header", required: true, schema: { type: "string" } }))
				const read = yield* importOpenApi(
					document(
						{
							"/items/{q}/{Q}": {
								parameters: [
									...headers(["Authorization", "aUtHoRiZaTiOn", "x-Request-Key", "X-REQUEST-KEY"]),
									{ name: "q", in: "query", schema: { type: "string" } },
								],
								get: {
									responses: OK,
									parameters: [
										...headers(["Host", "hOSt", "Q"]),
										{ name: "Q", in: "query", schema: { type: "string" } },
									],
								},
							},
						},
						{ securitySchemes: { key: { type: "apiKey", in: "header", name: "x-request-key" } } },
					),
				)
				expect(read.skipped).toEqual([])
				const [compiled] = read.operations
				const args = {
					path: { q: "left", Q: "right" },
					query: { q: "lower", Q: "upper" },
					headers: { Q: "header" },
				}
				expect(compile(compiled!.input_schema).check(args)).toBe(true)
				const request = requestOf(yield* buildRequest(compiled!, args, BASE), [])
				expect(request.url).toBe(`${BASE}/items/left/right?q=lower&Q=upper`)
				expect(request.headers.get("q")).toBe("header")
				for (const name of ["authorization", "host", "x-request-key"]) {
					expect(request.headers.has(name)).toBe(false)
				}
			}),
	)

	it.effect("reports required cookie parameters after resolving inheritance and overrides", () =>
		Effect.gen(function* () {
			const cookie = { name: "language", in: "cookie", schema: { type: "string" } }
			const read = yield* importOpenApi(
				document(
					{
						"/required": {
							parameters: [{ $ref: "#/components/parameters/RequiredLanguage" }],
							get: { responses: OK },
						},
						"/optional": {
							parameters: [{ ...cookie, required: true }],
							get: { parameters: [{ ...cookie, required: false }], responses: OK },
						},
						"/case-distinct": {
							parameters: [{ ...cookie, required: true }],
							get: {
								parameters: [{ ...cookie, name: "Language", required: false }],
								responses: OK,
							},
						},
						"/long": {
							get: {
								parameters: [{ ...cookie, name: "x".repeat(300), required: true }],
								responses: OK,
							},
						},
					},
					{ parameters: { RequiredLanguage: { ...cookie, required: true } } },
				),
			)
			expect(read.operations.map((entry) => [entry.name, entry.parameters])).toEqual([
				["get_optional", []],
			])
			expect(read.skipped).toEqual([
				{
					method: "get",
					path: "/required",
					reason: 'The required cookie parameter "language" is not supported.',
				},
				{
					method: "get",
					path: "/case-distinct",
					reason: 'The required cookie parameter "language" is not supported.',
				},
				{ method: "get", path: "/long", reason: "The required cookie parameter is not supported." },
			])
		}),
	)

	it.effect("skips a GET with a body and a path or header parameter that takes an object", () =>
		Effect.gen(function* () {
			const read = yield* importOpenApi(
				document({
					"/search": {
						get: {
							responses: OK,
							requestBody: { content: { "application/json": { schema: { type: "object" } } } },
						},
					},
					"/items/{filter}": {
						get: {
							responses: OK,
							parameters: [
								{ name: "filter", in: "path", required: true, schema: { type: "object" } },
							],
						},
					},
					"/tagged": {
						get: {
							responses: OK,
							parameters: [{ name: "X-Tags", in: "header", schema: { type: "object" } }],
						},
					},
					"/ok": { get: { responses: OK } },
				}),
			)
			expect(read.operations.map((entry) => entry.name)).toEqual(["get_ok"])
			expect(read.skipped.map((skip) => skip.reason)).toEqual([
				"A GET request cannot carry a body.",
				'The path parameter "filter" takes an object, which cannot be sent there.',
				'The header parameter "X-Tags" takes an object, which cannot be sent there.',
			])
		}),
	)

	it.effect(
		"follows references and alternatives before deciding a parameter takes only an object",
		() =>
			Effect.gen(function* () {
				const read = yield* importOpenApi(
					document(
						{
							"/byRef/{filter}": {
								get: {
									responses: OK,
									parameters: [
										{
											name: "filter",
											in: "path",
											required: true,
											schema: { $ref: "#/components/schemas/Filter" },
										},
									],
								},
							},
							"/either/{key}": {
								get: {
									responses: OK,
									parameters: [
										{
											name: "key",
											in: "path",
											required: true,
											schema: {
												anyOf: [{ type: "string" }, { $ref: "#/components/schemas/Filter" }],
											},
										},
									],
								},
							},
							"/objects/{key}": {
								get: {
									responses: OK,
									parameters: [
										{
											name: "key",
											in: "path",
											required: true,
											schema: {
												oneOf: [{ $ref: "#/components/schemas/Filter" }, { type: "object" }],
											},
										},
									],
								},
							},
						},
						{ schemas: { Filter: { type: "object", properties: { status: { type: "string" } } } } },
					),
				)
				expect(read.operations.map((entry) => entry.path)).toEqual(["/either/{key}"])
				expect(read.skipped.map((skip) => skip.path)).toEqual(["/byRef/{filter}", "/objects/{key}"])
				const [either] = read.operations
				if (either === undefined) {
					throw new Error("The scalar alternative must remain callable.")
				}
				const validator = compile(either.input_schema)
				const accepted = { path: { key: "open" } }
				expect(validator.check(accepted)).toBe(true)
				expect(validator.check({ path: { key: { status: "open" } } })).toBe(false)
				expect((yield* buildRequest(either, accepted, BASE)).url).toBe(`${BASE}/either/open`)
			}),
	)

	it.effect("preserves imported request media parameters through the JSON wire request", () =>
		Effect.gen(function* () {
			const cases = [
				{
					input: "Application/Vnd.Catalog+Json; version=2",
					expected: "application/vnd.catalog+json;version=2",
				},
				{
					input: 'application/json; profile="Release;Case"; charset=UTF-8',
					expected: 'application/json;profile="Release;Case";charset=UTF-8',
				},
				{ input: "application/vnd.catalog+json", expected: "application/vnd.catalog+json" },
				{
					input: 'application/example^revision+json;profile="Café"',
					expected: 'application/example^revision+json;profile="Café"',
				},
			]
			for (const { input, expected } of cases) {
				const imported = yield* importOpenApi(
					document({
						"/items": {
							post: {
								requestBody: {
									required: true,
									content: { [input]: { schema: { type: "object" } } },
								},
								responses: OK,
							},
						},
					}),
				)
				const [operation] = imported.operations
				expect(imported.skipped).toEqual([])
				if (operation === undefined) {
					return yield* Effect.die(new Error("Expected a callable JSON operation."))
				}
				expect(operation.body?.content_type).toBe(expected)
				const request = requestOf(
					yield* buildRequest(operation, { body: { title: "雪" } }, BASE),
					[],
				)
				const received = yield* Effect.promise(async () => {
					if (request.headers.get("content-type") !== expected) {
						return new Response(null, { status: 415 })
					}
					expect(await request.text()).toBe('{"title":"雪"}')
					return new Response(null, { status: 204 })
				})
				expect(received.status).toBe(204)
			}
		}),
	)

	it.effect("skips required request media the JSON writer cannot represent", () =>
		Effect.gen(function* () {
			const bodyFor = (contentType: string, required: boolean) => ({
				post: {
					requestBody: { required, content: { [contentType]: { schema: { type: "object" } } } },
					responses: OK,
				},
			})
			const imported = yield* importOpenApi(
				document({
					"/bad-quote": bodyFor('application/json; profile="unfinished', true),
					"/bad-charset": bodyFor("application/json; charset=utf-16", true),
					"/wider-charset": bodyFor("application/example^revision+json; charset=utf-16", true),
					"/wildcard": bodyFor("application/*+json", true),
					"/unregistered": bodyFor("application/+foo+json", true),
					"/double-charset": bodyFor("application/json; charset=utf-8; Charset=utf-16", true),
					"/double-charset-reversed": bodyFor(
						"application/json; charset=utf-16; Charset=utf-8",
						true,
					),
					"/double-profile": bodyFor("application/json; profile=release; PROFILE=trial", true),
					"/long": bodyFor(`application/json; profile=${"a".repeat(240)}`, true),
					"/optional": bodyFor("application/json; charset=unknown", false),
				}),
			)
			expect(imported.skipped.map(({ path, reason }) => [path, reason])).toEqual([
				["/bad-quote", "The request body has no supported JSON media type."],
				["/bad-charset", "The request body has no supported JSON media type."],
				["/wider-charset", "The request body has no supported JSON media type."],
				["/wildcard", "The request body is not JSON."],
				["/unregistered", "The request body is not JSON."],
				["/double-charset", "The request body has no supported JSON media type."],
				["/double-charset-reversed", "The request body has no supported JSON media type."],
				["/double-profile", "The request body has no supported JSON media type."],
				["/long", "The request body has no supported JSON media type."],
			])
			const [optional] = imported.operations
			if (optional === undefined) {
				return yield* Effect.die(new Error("Expected the optional operation."))
			}
			expect(optional.path).toBe("/optional")
			expect(optional.body).toBeUndefined()
			const request = requestOf(yield* buildRequest(optional, {}, BASE), [])
			expect(request.body).toBeNull()
			expect(request.headers.has("content-type")).toBe(false)
		}),
	)

	it.effect("compiles directional required fields consistently for OpenAPI 3.0", () =>
		Effect.gen(function* () {
			const component = (name: string) => ({ $ref: `#/components/schemas/${name}` })
			const example = { required: ["id"], properties: { id: { readOnly: true } } }
			const note = {
				type: "object",
				required: ["id", "name", "draft"],
				example,
				properties: {
					id: { allOf: [component("ServerId"), { maxLength: 30 }] },
					name: { type: "string", minLength: 1 },
					draft: { type: "string", writeOnly: true },
				},
			}
			const nested = { type: "array", items: note }
			const json = (schema: Schema.JsonObject) => ({ "application/json": { schema } })
			const response = (schema: Schema.JsonObject) => ({
				"200": { description: "Saved note", content: json(schema) },
			})
			const bodyOperation = (operationId: string, schema: Schema.JsonObject) => ({
				post: {
					operationId,
					requestBody: { required: true, content: json(schema) },
					responses: response(schema),
				},
			})
			const paths = {
				"/notes": bodyOperation("createNote", component("Note")),
				"/batches": bodyOperation("createBatch", nested),
				"/search": {
					get: {
						operationId: "searchNotes",
						parameters: [
							{ name: "note", in: "query", required: true, content: json(component("Note")) },
						],
						responses: response(component("Note")),
					},
				},
			}
			const components = {
				schemas: {
					Note: note,
					ServerId: component("Key"),
					Key: { $ref: "#/x-tool-types/Key" },
				},
			}
			const request = { name: "Draft note", draft: "private drafting text" }
			const returned = { id: "note_1", name: "Draft note" }
			const complete = { ...request, ...returned }
			for (const [version, expected] of [
				["3.0.3", true],
				["3.1.0", false],
			] as const) {
				for (const ordered of [paths, Object.fromEntries(Object.entries(paths).reverse())]) {
					const source = {
						...document(ordered, components, version),
						"x-tool-types": { Key: { type: "string", readOnly: true } },
					}
					const before = JSON.stringify(source)
					const { operations, skipped } = yield* importOpenApi(source)
					expect(skipped).toEqual([])
					expect(operations).toHaveLength(3)
					for (const operation of operations) {
						const submitted = (value: Schema.JsonObject) =>
							operation.name === "searchNotes"
								? { query: { note: value } }
								: { body: operation.name === "createBatch" ? [value] : value }
						const result = (value: Schema.JsonObject) =>
							operation.name === "createBatch" ? [value] : value
						assert.ok(operation.output_schema)
						const input = compile(operation.input_schema)
						const output = compile(operation.output_schema)
						if (operation.name === "createNote") {
							expect(operation.output_schema).toMatchObject({
								$defs: { Note: { examples: [example] } },
							})
						}
						expect(input.check(submitted(request)), operation.name).toBe(expected)
						expect(output.check(result(returned)), operation.name).toBe(expected)
						expect(input.check(submitted(complete))).toBe(true)
						expect(output.check(result(complete))).toBe(true)
						expect(input.check(submitted({ id: "note_1", name: "Draft note" }))).toBe(false)
						expect(input.check(submitted({ id: "note_1", draft: "private" }))).toBe(false)
						expect(output.check(result({ name: "Draft note", draft: "private" }))).toBe(false)
						expect(output.check(result({ id: "note_1", draft: "private" }))).toBe(false)
						expect(input.check(submitted({ ...complete, id: 1 }))).toBe(false)
						expect(output.check(result({ ...complete, draft: 1 }))).toBe(false)
					}
					expect(JSON.stringify(source)).toBe(before)
				}
			}
		}),
	)

	it.effect("keeps directional requiredness local to each composed schema use", () =>
		Effect.gen(function* () {
			const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
			const readOnly = { type: "string", readOnly: true }
			const readId = { type: "object", properties: { id: readOnly } }
			const withRequiredId = (id: Schema.JsonObject) => ({
				type: "object",
				properties: { id },
				required: ["id"],
			})
			const schema = {
				type: "object",
				properties: {
					composed: { allOf: [ref("Required"), ref("ReadProperties")] },
					standalone: ref("Required"),
					positive: ref("ReadRequired"),
					negative: { not: ref("ReadRequired") },
					conflict: { allOf: [ref("ReadRequired"), ref("WriteProperties")] },
					nullable: withRequiredId({ nullable: true, allOf: [ref("Id")] }),
					alternative: withRequiredId({ anyOf: [ref("Id"), { type: "number" }] }),
					parentReadOnly: {
						properties: { id: readOnly },
						anyOf: [{ required: ["id"] }, { required: ["other"] }],
					},
					parentWriteOnly: {
						properties: { id: { type: "string", writeOnly: true } },
						anyOf: [withRequiredId(readOnly), { required: ["other"] }],
					},
					exclusive: { oneOf: [ref("ReadRequired"), { required: ["other"] }] },
				},
			}
			const { operations } = yield* importOpenApi(
				document(
					{
						"/notes": {
							post: {
								responses: OK,
								requestBody: { required: true, content: { "application/json": { schema } } },
							},
						},
					},
					{
						schemas: {
							Id: readOnly,
							Required: { type: "object", required: ["id"] },
							ReadProperties: readId,
							ReadRequired: { ...readId, required: ["id"] },
							WriteProperties: {
								type: "object",
								properties: { id: { type: "string", writeOnly: true } },
							},
						},
					},
					"3.0.3",
				),
			)
			const [operation] = operations
			assert.ok(operation)
			const input = compile(operation.input_schema)
			for (const [body, expected] of [
				[{ composed: {} }, true],
				[{ composed: { id: 7 } }, false],
				[{ standalone: {} }, false],
				[{ standalone: { id: "n1" } }, true],
				[{ positive: {} }, true],
				[{ negative: {} }, true],
				[{ negative: { id: "n1" } }, false],
				[{ conflict: {} }, false],
				[{ nullable: {} }, true],
				[{ nullable: { id: null } }, true],
				[{ nullable: { id: 7 } }, false],
				[{ alternative: {} }, false],
				[{ parentReadOnly: {} }, true],
				[{ parentWriteOnly: {} }, false],
				[{ parentWriteOnly: { id: "n1" } }, true],
				[{ exclusive: { other: "other" } }, true],
				[{ exclusive: {} }, false],
			] as const) {
				expect(input.check({ body }), JSON.stringify(body)).toBe(expected)
			}
		}),
	)

	it.effect(
		"keeps unchanged directional required reference targets within the definition budget",
		() =>
			Effect.gen(function* () {
				const untouched = {
					type: "object",
					required: ["value"],
					properties: { value: { type: "string" } },
				}
				const ref = { $ref: "#/components/schemas/Holder/properties/value" }
				const negative = { $ref: "#/components/schemas/Holder" }
				for (const input of [
					{ properties: { id: { type: "string", readOnly: true }, nested: ref } },
					{ properties: { id: { type: "string", readOnly: true } }, not: negative },
				]) {
					const { operations } = yield* importOpenApi(
						document(
							{
								"/notes": {
									post: {
										responses: OK,
										requestBody: {
											required: true,
											content: { "application/json": { schema: { type: "object", ...input } } },
										},
									},
								},
							},
							{ schemas: { Holder: { type: "object", properties: { value: untouched } } } },
							"3.0.3",
						),
						undefined,
						{ maxDefinitionsPerTool: 1 },
					)
					expect(Object.keys(operations[0]?.input_schema["$defs"] ?? {})).toEqual(["Holder"])
				}
			}),
	)

	it.effect("reuses shared definitions when directional required rules are equivalent", () =>
		Effect.gen(function* () {
			const required = { type: "object", required: ["id"], properties: { id: { type: "string" } } }
			const names = Array.from({ length: 33 }, (_, index) => `Rule${index}`)
			const allOf = names.map((name) => ({ $ref: `#/components/schemas/${name}` }))
			const schema = {
				type: "object",
				properties: {
					marker: { type: "string", readOnly: true },
					ordinary: { allOf },
					writeOnly: { allOf, properties: { id: { type: "string", writeOnly: true } } },
				},
			}
			const { operations } = yield* importOpenApi(
				document(
					{
						"/notes": {
							post: {
								responses: OK,
								requestBody: { required: true, content: { "application/json": { schema } } },
							},
						},
					},
					{ schemas: Object.fromEntries(names.map((name) => [name, required])) },
					"3.0.3",
				),
			)
			const [operation] = operations
			assert.ok(operation)
			expect(Object.keys(operation.input_schema["$defs"] ?? {}).sort()).toEqual(names.sort())
			const check = compile(operation.input_schema)
			expect(check.check({ body: { ordinary: {}, writeOnly: {} } })).toBe(false)
			expect(check.check({ body: { ordinary: { id: "one" }, writeOnly: { id: "two" } } })).toBe(
				true,
			)
		}),
	)

	it.effect("counts a replaced directional definition once in the compiled length", () =>
		Effect.gen(function* () {
			const schema = {
				allOf: [
					{ $ref: "#/components/schemas/Required" },
					{ properties: { id: { type: "string", readOnly: true } } },
				],
			}
			const { operations } = yield* importOpenApi(
				document(
					{
						"/notes": {
							post: {
								responses: OK,
								requestBody: { required: true, content: { "application/json": { schema } } },
							},
						},
					},
					{
						schemas: {
							Required: { type: "object", required: ["id"], example: { id: "x".repeat(110_000) } },
						},
					},
					"3.0.3",
				),
			)
			const [operation] = operations
			assert.ok(operation)
			expect(Object.keys(operation.input_schema["$defs"] ?? {})).toHaveLength(1)
			expect(JSON.stringify(operation.input_schema).length).toBeLessThan(120_000)
			expect(compile(operation.input_schema).check({ body: {} })).toBe(true)
		}),
	)

	it.effect("validates reusable same-document schema pointers in both supported dialects", () =>
		Effect.gen(function* () {
			const schema = { type: "number", minimum: 5 }
			const target = "#/components/requestBodies/Amount~0~1Entry/content/application~1json/schema"
			const pathsFor = (ref: string) => ({
				"/amount": {
					post: {
						requestBody: {
							required: true,
							content: { "application/json": { schema: { $ref: ref } } },
						},
						responses: OK,
					},
				},
			})
			const components = {
				schemas: { Amount: schema, Invoice: { type: "object", properties: { amount: schema } } },
				requestBodies: { "Amount~/Entry": { content: { "application/json": { schema } } } },
			}
			for (const version of ["3.0.3", "3.1.0"]) {
				for (const ref of [
					"#/components/schemas/Amount",
					"#/components/schemas/Invoice/properties/amount",
					target,
				]) {
					const imported = yield* importOpenApi(document(pathsFor(ref), components, version))
					const [operation] = imported.operations
					if (operation === undefined) {
						return yield* Effect.die(new Error("Expected the local schema operation."))
					}
					const expected = compile(operation.input_schema)
					expect([7, 4, "7"].map((body) => expected.check({ body }))).toEqual([true, false, false])
				}
			}
			const missing = yield* importOpenApi(
				document(pathsFor(target.replace("Amount", "Missing")), components),
			)
			expect(missing.operations[0]?.input_schema).toMatchObject({
				properties: {
					body: { description: "A reference that could not be resolved was left out." },
				},
			})
		}),
	)

	it.effect("keeps generated pointers separate from authored refs and respects their base", () =>
		Effect.gen(function* () {
			const array = "#/components/schemas/Pair/prefixItems"
			const authored = "#/$defs/openapi-pointer-1"
			const components = {
				schemas: { Pair: { type: "array", prefixItems: [{ type: "string" }, { type: "number" }] } },
			}
			const post = (schema: Schema.JsonObject) => ({
				post: {
					requestBody: { required: true, content: { "application/json": { schema } } },
					responses: OK,
				},
			})
			const result = yield* importOpenApi(
				document(
					{
						"/first": post({ $ref: authored }),
						"/both": post({
							type: "object",
							properties: {
								authored: { $ref: authored },
								resolved: { $id: "", $ref: array + "/1" },
							},
						}),
						"/invalid-index": post({ $ref: array + "/01" }),
						"/embedded-base": post({ $id: "another-resource", $ref: array + "/1" }),
					},
					components,
				),
			)
			const check = (path: string, body: unknown) => {
				const operation = result.operations.find((candidate) => candidate.path === path)
				if (operation === undefined) {
					throw new Error("Expected operation " + path)
				}
				return compile(operation.input_schema).check({ body })
			}
			expect(check("/first", "authored missing reference")).toBe(true)
			expect(check("/both", { authored: "missing", resolved: 7 })).toBe(true)
			expect(check("/both", { authored: 7, resolved: "invalid" })).toBe(false)
			expect(check("/invalid-index", "unresolved index")).toBe(true)
			expect(check("/embedded-base", "local to another resource")).toBe(true)
		}),
	)

	it.effect("leaves out references that would validate the same input in a cycle", () =>
		Effect.gen(function* () {
			const pointer = (name: string) =>
				`#/components/requestBodies/${name}/content/application~1json/schema`
			const json = (schema: Schema.JsonObject) => ({ content: { "application/json": { schema } } })
			const post = (ref: string) => ({
				post: { requestBody: { required: true, ...json({ $ref: ref }) }, responses: OK },
			})
			const read = yield* importOpenApi(
				document(
					{
						"/self": post(pointer("Self")),
						"/mutual": post(pointer("First")),
						"/local": post(pointer("Local")),
						"/dependent": post(pointer("Dependent")),
						"/dynamic": post(pointer("Dynamic")),
						"/valid": post(pointer("Valid")),
					},
					{
						requestBodies: {
							Self: json({ $ref: pointer("Self") }),
							First: json({ allOf: [{ $ref: pointer("Second") }] }),
							Second: json({ $ref: pointer("First") }),
							Local: json({ $defs: { Chain: { $ref: pointer("Local") } }, $ref: "#/$defs/Chain" }),
							Dependent: json({ dependencies: { key: { $ref: pointer("Dependent") } } }),
							Dynamic: json({ $dynamicAnchor: "loop", $dynamicRef: "#loop" }),
							Valid: json({ $ref: pointer("Bounds") }),
							Bounds: json({ type: "number", minimum: 5 }),
						},
					},
				),
			)
			expect(read.operations.map(({ path }) => path)).toEqual([
				"/self",
				"/mutual",
				"/local",
				"/dependent",
				"/dynamic",
				"/valid",
			])
			for (const operation of read.operations) {
				if (operation.path !== "/valid") {
					const body = operation.input_schema.properties
					if (!Schema.is(Schema.JsonObject)(body) || !Schema.is(Schema.JsonObject)(body.body)) {
						throw new Error("Expected a bundled request schema.")
					}
					const ref = body.body["$ref"]
					const definitions = operation.input_schema["$defs"]
					if (typeof ref !== "string" || !Schema.is(Schema.JsonObject)(definitions)) {
						throw new Error("Expected a generated definition.")
					}
					expect(definitions[ref.split("/").at(-1) ?? ""]).toEqual({
						description: "A reference that could not be resolved was left out.",
					})
				}
				const validate = compile(operation.input_schema)
				expect(validate.check({ body: 7 })).toBe(true)
				expect(validate.check({ body: 4 })).toBe(operation.path !== "/valid")
			}
		}),
	)

	it.effect("leaves an independently based schema on the unresolved fallback", () =>
		Effect.gen(function* () {
			const read = yield* importOpenApi(
				document(
					{
						"/amount": {
							post: {
								requestBody: {
									required: true,
									content: {
										"application/json": {
											schema: {
												$ref: "#/components/requestBodies/Amount/content/application~1json/schema",
											},
										},
									},
								},
								responses: OK,
							},
						},
					},
					{
						requestBodies: {
							Amount: {
								content: {
									"application/json": {
										schema: {
											$id: "another-resource",
											$ref: "#limit",
											$defs: { Bound: { $anchor: "limit", type: "number", minimum: 5 } },
										},
									},
								},
							},
						},
					},
				),
			)
			expect(read.operations[0]?.input_schema).toMatchObject({
				properties: {
					body: { description: "A reference that could not be resolved was left out." },
				},
			})
		}),
	)

	it.effect("does not bind an unresolved dynamic reference to a generated definition", () =>
		Effect.gen(function* () {
			const existing = "root.json#/$defs/openapi-pointer-1"
			const target = "#/components/requestBodies/Amount/content/application~1json/schema"
			const result = yield* importOpenApi(
				document(
					{
						"/amount": {
							post: {
								requestBody: {
									required: true,
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													authored: { $dynamicRef: existing },
													generated: { $ref: target },
												},
											},
										},
									},
								},
								responses: OK,
							},
						},
					},
					{
						requestBodies: {
							Amount: { content: { "application/json": { schema: { type: "number" } } } },
						},
					},
				),
			)
			const operation = result.operations[0]
			if (operation === undefined) {
				throw new Error("Expected the operation with a dynamic reference.")
			}
			expect(operation.input_schema).toMatchObject({
				$defs: {
					"openapi-pointer-2": { type: "number" },
				},
				properties: {
					body: {
						properties: {
							authored: { $dynamicRef: existing },
							generated: { $ref: "#/$defs/openapi-pointer-2" },
						},
					},
				},
			})
			expect(() => compile(operation.input_schema)).toThrow(/Unresolved/u)
		}),
	)

	it.effect("keeps copied schemas separate from the original operation's definitions", () =>
		Effect.gen(function* () {
			const ref = (name: string) => ({
				$ref: `#/components/requestBodies/${name}/content/application~1json/schema`,
			})
			const json = (schema: Schema.JsonObject) => ({
				content: { "application/json": { schema } },
			})
			const post = (schema: Schema.JsonObject) => ({
				post: { requestBody: { required: true, ...json(schema) }, responses: OK },
			})
			const result = yield* importOpenApi(
				document(
					{
						"/isolated": post({
							type: "object",
							properties: {
								original: { $ref: "#/$defs/Local" },
								copied: ref("UnusedDefinition"),
							},
						}),
						"/mixed": post({
							type: "object",
							properties: {
								good: ref("UnusedDefinition"),
								bad: ref("Malformed"),
							},
						}),
						"/dynamic": post({
							type: "object",
							$defs: { Bound: { type: "number", minimum: 5 } },
							properties: {
								static: { $ref: "#/$defs/Bound" },
								dynamic: { $dynamicRef: "#/$defs/Bound" },
								copied: ref("UnusedDefinition"),
							},
						}),
						"/malformed": post(ref("Malformed")),
						"/component": post(ref("Component")),
						"/id": post(ref("Identified")),
					},
					{
						schemas: {
							Native: { type: "object", properties: { child: { $dynamicRef: "#missing" } } },
						},
						requestBodies: {
							UnusedDefinition: json({
								type: "number",
								minimum: 5,
								$defs: { Local: { type: "string" } },
							}),
							Malformed: json({ type: "object", properties: { child: "invalid" } }),
							Component: json({ $ref: "#/components/schemas/Native" }),
							Identified: json({ $id: "#resource", type: "number", minimum: 5 }),
						},
					},
				),
			)
			expect(result.operations.map(({ path }) => path)).toEqual([
				"/isolated",
				"/mixed",
				"/dynamic",
				"/malformed",
				"/component",
				"/id",
			])
			for (const operation of result.operations) {
				const validate = compile(operation.input_schema)
				if (operation.path === "/isolated") {
					expect(validate.check({ body: { original: 3, copied: 7 } })).toBe(true)
					expect(validate.check({ body: { original: 3, copied: 4 } })).toBe(false)
				} else if (operation.path === "/mixed") {
					expect(validate.check({ body: { good: 7, bad: "value" } })).toBe(true)
					expect(validate.check({ body: { good: 4, bad: "value" } })).toBe(false)
				} else if (operation.path === "/dynamic") {
					expect(validate.check({ body: { static: 7, dynamic: 7, copied: 7 } })).toBe(true)
					expect(validate.check({ body: { static: 7, dynamic: 7, copied: 4 } })).toBe(false)
				} else {
					expect(validate.check({ body: 4 })).toBe(true)
				}
			}
		}),
	)

	it.effect("preserves existing component pointers and normalizes an empty fragment id", () =>
		Effect.gen(function* () {
			const schema = { type: "number", minimum: 5 }
			const body = (ref: string, id?: string) => ({
				post: {
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: { $ref: ref, ...(id === undefined ? {} : { $id: id }) },
							},
						},
					},
					responses: OK,
				},
			})
			const result = yield* importOpenApi(
				document(
					{
						"/embedded": body("#/components/schemas/Embedded/properties/amount"),
						"/same-base": body(
							"#/components/requestBodies/Amount/content/application~1json/schema",
							"#",
						),
					},
					{
						schemas: {
							Embedded: {
								$id: "embedded-resource",
								type: "object",
								properties: { amount: schema },
							},
						},
						requestBodies: { Amount: { content: { "application/json": { schema } } } },
					},
				),
			)
			expect(result.operations.map(({ path }) => path)).toEqual(["/embedded", "/same-base"])
			for (const operation of result.operations) {
				const validate = compile(operation.input_schema)
				expect([4, 7, "7"].map((body) => validate.check({ body }))).toEqual([false, true, false])
			}
		}),
	)

	it.effect(
		"keeps distinct pointers, repeated references, cycles and literal keywords separate",
		() =>
			Effect.gen(function* () {
				const alpha = "#/components/requestBodies/Alpha/content/application~1json/schema"
				const beta = "#/components/requestBodies/Beta/content/application~1json/schema"
				const imported = yield* importOpenApi(
					document(
						{
							"/tree": {
								post: {
									requestBody: {
										required: true,
										content: {
											"application/json": {
												schema: {
													type: "object",
													properties: {
														alpha: { $ref: alpha },
														repeat: { $ref: alpha, description: "same pointer" },
														beta: { $ref: beta },
														literal: { default: { $ref: "#/this/is/data" } },
													},
													required: ["alpha", "repeat", "beta"],
												},
											},
										},
									},
									responses: OK,
								},
							},
						},
						{
							schemas: { "openapi-pointer-1": { type: "boolean" } },
							requestBodies: {
								Alpha: {
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													value: { type: "number", minimum: 5 },
													child: { $ref: alpha },
												},
												required: ["value"],
											},
										},
									},
								},
								Beta: {
									content: { "application/json": { schema: { type: "string", minLength: 3 } } },
								},
							},
						},
					),
				)
				const [operation] = imported.operations
				if (operation === undefined) {
					return yield* Effect.die(new Error("Expected the local recursive schema operation."))
				}
				const body = { alpha: { value: 7, child: { value: 8 } }, repeat: { value: 5 }, beta: "yes" }
				const check = compile(operation.input_schema)
				expect(check.check({ body })).toBe(true)
				expect(check.check({ body: { ...body, alpha: { value: 7, child: { value: 4 } } } })).toBe(
					false,
				)
				expect(check.check({ body: { ...body, repeat: { value: 4 } } })).toBe(false)
				expect(check.check({ body: { ...body, beta: "no" } })).toBe(false)
				expect(operation.input_schema).toMatchObject({
					properties: {
						body: { properties: { literal: { default: { $ref: "#/this/is/data" } } } },
					},
				})
			}),
	)

	it.effect("builds one input schema with path, query, headers and body, sharing definitions", () =>
		Effect.gen(function* () {
			const read = yield* importOpenApi(
				document(
					{
						"/items/{id}": {
							put: {
								operationId: "putItem",
								parameters: [
									{ name: "id", in: "path", required: true, schema: { type: "string" } },
									{ name: "dry", in: "query", schema: { type: "boolean" } },
								],
								requestBody: {
									required: true,
									content: {
										"application/json": { schema: { $ref: "#/components/schemas/Item" } },
									},
								},
								responses: {
									"200": {
										description: "ok",
										content: {
											"application/json": { schema: { $ref: "#/components/schemas/Item" } },
										},
									},
								},
							},
						},
					},
					{ schemas: { Item: { type: "object", properties: { name: { type: "string" } } } } },
				),
			)
			const [put] = read.operations
			expect(put?.body).toEqual({ content_type: "application/json", required: true })
			expect(put?.input_schema).toMatchObject({
				type: "object",
				required: ["path", "body"],
				properties: {
					path: { required: ["id"] },
					query: { properties: { dry: { type: "boolean" } } },
					body: { $ref: "#/$defs/Item" },
				},
				$defs: { Item: { type: "object" } },
			})
			expect(put?.output_schema).toMatchObject({ $ref: "#/$defs/Item", $defs: { Item: {} } })
		}),
	)

	it.effect("imports a selected set of operations from the Checkfu API's own document", () =>
		Effect.gen(function* () {
			const text = readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8")
			expect(yield* reasonOf(importOpenApi(text))).toBe("compiled_too_large")
			const operations = ["agents_list", "environments_list", "models_list"]
			const read = yield* importOpenApi(text, { operations })
			expect(read.operations.map(({ name }) => name).sort()).toEqual(operations)
			expect(read.operations.every(isOperation)).toBe(true)
		}),
	)
})

describe("buildRequest", () => {
	it.effect("requires the exact scalar values of imported fixed query parameters", () =>
		Effect.gen(function* () {
			const {
				operations: [compiled],
			} = yield* importOpenApi(
				document({
					"/items": {
						get: {
							operationId: "listItems",
							parameters: [
								{ in: "query", name: "limit", required: true, schema: { const: 10 } },
								{ in: "query", name: "view", schema: { enum: ["public"] } },
								{ in: "query", name: "archived", schema: { const: false } },
							],
							responses: OK,
						},
					},
				}),
			)
			assert.ok(compiled)
			const matching = { limit: 10, view: "public", archived: false }
			expect((yield* buildRequest(compiled, { query: matching }, BASE)).url).toBe(
				`${BASE}/items?limit=10&view=public&archived=false`,
			)
			expect((yield* buildRequest(compiled, { query: { limit: 10 } }, BASE)).url).toBe(
				`${BASE}/items?limit=10`,
			)
			expect(yield* reasonOf(buildRequest(compiled, {}, BASE))).toBe("missing_argument")

			const overrides = [
				["limit", 11],
				["limit", "10"],
				["limit", [10]],
				["view", "private"],
				["archived", true],
			] as const
			for (const [name, value] of overrides) {
				const result = yield* Effect.result(
					buildRequest(compiled, { query: { ...matching, [name]: value } }, BASE),
				)
				expect(result).toMatchObject({
					_tag: "Failure",
					failure: { reason: "invalid_arguments", parameter: name },
				})
			}
		}),
	)

	it.effect("detects overlapping query names and preserves distinct wire encodings", () =>
		Effect.gen(function* () {
			const string = { type: "string" }
			const object = { type: "object", additionalProperties: string }
			const {
				operations: [compiled],
			} = yield* importOpenApi(
				document(
					{
						"/search": {
							get: {
								operationId: "search",
								parameters: [
									{ in: "query", name: "filter", schema: object },
									{ in: "query", name: "page", schema: string },
									{
										in: "query",
										name: "tag",
										schema: { allOf: [{ type: "array", items: string }, { minItems: 1 }] },
									},
									{ in: "query", name: "other", schema: { $ref: "#/components/schemas/Filter" } },
									{
										in: "query",
										name: "scope",
										style: "deepObject",
										explode: true,
										schema: object,
									},
									{
										in: "query",
										name: "page+token",
										schema: {
											anyOf: [{ $ref: "#/components/schemas/Cursor" }, { type: "null" }],
										},
									},
									{ in: "query", name: "mode", schema: { enum: ["brief", "full"] } },
									{ in: "query", name: "view", schema: { const: "public" } },
									{ in: "query", name: "mixed", schema: { oneOf: [object, string] } },
								],
								responses: OK,
							},
						},
					},
					{ schemas: { Filter: object, Cursor: string } },
				),
			)
			assert.ok(compiled)
			const validator = compile(compiled.input_schema)
			const distinct: ReadonlyArray<readonly [Schema.JsonObject, string]> = [
				[{ page: "next" }, "?page=next"],
				[
					{
						filter: { region: "east" },
						page: "next",
						tag: ["a", "b"],
						other: { realm: "west" },
						scope: { page: "inside" },
					},
					"?region=east&page=next&tag=a&tag=b&realm=west&scope%5Bpage%5D=inside",
				],
				[
					{ filter: { Page: "separate", "x & ü": "a b", "page%2Btoken": "literal" } },
					"?Page=separate&x%20%26%20%C3%BC=a%20b&page%252Btoken=literal",
				],
				[
					{ filter: { other: "flat", scope: "flat", mixed: "flat" } },
					"?other=flat&scope=flat&mixed=flat",
				],
			]
			for (const [query, expected] of distinct) {
				expect(validator.check({ query })).toBe(true)
				const request = yield* buildRequest(compiled, { query }, BASE)
				expect(new URL(request.url).search).toBe(expected)
			}

			const conflicts: ReadonlyArray<Schema.JsonObject> = [
				{ filter: { page: "next" } },
				{ filter: { page: "next" }, page: "first" },
				{ filter: { tag: "a" } },
				{ filter: { "page+token": "reserved" } },
				{ filter: { mode: "brief" } },
				{ filter: { view: "public" } },
				{ filter: { region: "east" }, other: { region: "west" } },
				{ filter: { "scope[page]": "outside" }, scope: { page: "inside" } },
				{ filter: { mixed: "outside" }, mixed: "inside" },
			]
			for (const query of conflicts) {
				expect(validator.check({ query })).toBe(true)
				expect(yield* Effect.result(buildRequest(compiled, { query }, BASE))).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "OpenApiRequestError", reason: "invalid_arguments" },
				})
			}
		}),
	)

	it.effect("resolves query field schemas within their embedded resources", () =>
		Effect.gen(function* () {
			const string = { type: "string" }
			const object = { type: "object", additionalProperties: string }
			const {
				operations: [compiled],
			} = yield* importOpenApi(
				document(
					{
						"/search": {
							get: {
								parameters: [
									{ in: "query", name: "filter", schema: object },
									{
										in: "query",
										name: "page",
										schema: {
											allOf: [
												{
													$id: "https://schemas.example.com/page",
													allOf: [{ $ref: "#/$defs/Cursor" }],
													$defs: { Cursor: object },
												},
											],
										},
									},
									{
										in: "query",
										name: "key",
										schema: {
											anyOf: [
												{
													$id: "https://schemas.example.com/key",
													anyOf: [{ $ref: "#/$defs/Offset" }, { type: "null" }],
													$defs: { Offset: string },
												},
											],
										},
									},
									{ in: "query", name: "value", schema: { $ref: "#/components/schemas/Cursor" } },
									{ in: "query", name: "meta", schema: { $ref: "#/components/schemas/Offset" } },
								],
								responses: OK,
							},
						},
					},
					{ schemas: { Cursor: string, Offset: object } },
				),
			)
			assert.ok(compiled)
			const validator = compile(compiled.input_schema)
			expect(validator.check({ query: { page: { offset: "next" }, key: "next" } })).toBe(true)
			expect(validator.check({ query: { page: "next" } })).toBe(false)
			const disjoint = { query: { filter: { page: "next" } } }
			expect(validator.check(disjoint)).toBe(true)
			const request = yield* buildRequest(compiled, disjoint, BASE)
			expect(request.url).toBe(`${BASE}/search?page=next`)
			const conflict = { query: { filter: { key: "next" } } }
			expect(validator.check(conflict)).toBe(true)
			expect(yield* Effect.result(buildRequest(compiled, conflict, BASE))).toMatchObject({
				_tag: "Failure",
				failure: { reason: "invalid_arguments", parameter: "filter" },
			})
		}),
	)

	it.effect("resolves a declared query field after a deeper schema walk", () =>
		Effect.gen(function* () {
			const chainLength = 42
			const ref = (name: string) => ({ $ref: `#/$defs/${name}` })
			const chain = Object.fromEntries(
				Array.from({ length: chainLength }, (_, index) => [
					`Step${index}`,
					{ allOf: [{ allOf: [ref(index + 1 === chainLength ? "Leaf" : `Step${index + 1}`)] }] },
				]),
			)
			const compiled = operation({
				path: "/search",
				parameters: [
					parameter("filter", "query"),
					parameter("first", "query"),
					parameter("second", "query"),
				],
				input_schema: {
					type: "object",
					properties: {
						query: {
							type: "object",
							properties: {
								filter: { type: "object", additionalProperties: { type: "string" } },
								first: ref("Step0"),
								second: ref("Leaf"),
							},
						},
					},
					$defs: { ...chain, Leaf: { allOf: [{ type: "string" }] } },
				},
			})
			const validator = compile(compiled.input_schema)
			for (const filter of [
				{ first: "x", second: "x" },
				{ second: "x", first: "x" },
			]) {
				const args = { query: { filter } }
				expect(validator.check(args)).toBe(true)
				expect(yield* Effect.result(buildRequest(compiled, args, BASE))).toMatchObject({
					_tag: "Failure",
					failure: { reason: "invalid_arguments", parameter: "filter" },
				})
			}
		}),
	)

	it.effect("preserves a query field with an unresolved recursive form", () =>
		Effect.gen(function* () {
			const cursor = { $ref: "#/$defs/Cursor" }
			const compiled = operation({
				path: "/search",
				parameters: [parameter("filter", "query"), parameter("cursor", "query")],
				input_schema: {
					type: "object",
					properties: {
						query: {
							type: "object",
							properties: {
								filter: { type: "object", additionalProperties: { type: "string" } },
								cursor,
							},
						},
					},
					$defs: { Cursor: { anyOf: [cursor, { type: "object" }] } },
				},
			})
			const args = { query: { filter: { cursor: "next" } } }
			expect(compile(compiled.input_schema).check(args)).toBe(true)
			const request = yield* buildRequest(compiled, args, BASE)
			expect(request.url).toBe(`${BASE}/search?cursor=next`)
		}),
	)

	it.effect("requires a wire representation only for required query values", () =>
		Effect.gen(function* () {
			const array = { type: "array", items: { type: "string" } }
			const object = { type: "object", properties: { kind: { type: "string" } } }
			const repeated = { style: "form", explode: true, schema: array }
			const flat = { style: "form", explode: true, schema: object }
			const deep = { style: "deepObject", explode: true, schema: object }
			const cases: ReadonlyArray<{
				readonly label: string
				readonly definition: {
					readonly style?: string
					readonly explode?: boolean
					readonly required?: boolean
					readonly schema?: Schema.JsonObject
					readonly content?: Schema.JsonObject
				}
				readonly value?: Schema.Json
				readonly pairs: ReadonlyArray<readonly [string, string]> | null
			}> = [
				{ label: "empty exploded array", definition: repeated, value: [], pairs: null },
				{ label: "empty exploded object", definition: flat, value: {}, pairs: null },
				{ label: "empty deepObject", definition: deep, value: {}, pairs: null },
				{
					label: "empty joined array",
					definition: { ...repeated, explode: false },
					value: [],
					pairs: [["tags", ""]],
				},
				{ label: "optional omission", definition: { ...repeated, required: false }, pairs: [] },
				{
					label: "optional empty array",
					definition: { ...repeated, required: false },
					value: [],
					pairs: [],
				},
				{
					label: "empty JSON array",
					definition: { content: { "application/json": { schema: array } } },
					value: [],
					pairs: [["tags", "[]"]],
				},
				{
					label: "empty JSON object",
					definition: { content: { "application/json": { schema: object } } },
					value: {},
					pairs: [["tags", "{}"]],
				},
				{
					label: "empty string",
					definition: { schema: { type: "string" } },
					value: "",
					pairs: [["tags", ""]],
				},
				{
					label: "one exploded element",
					definition: repeated,
					value: ["one"],
					pairs: [["tags", "one"]],
				},
				{
					label: "one exploded property",
					definition: flat,
					value: { kind: "one" },
					pairs: [["kind", "one"]],
				},
				{
					label: "one deepObject property",
					definition: deep,
					value: { kind: "one" },
					pairs: [["tags[kind]", "one"]],
				},
			]
			for (const { label, definition, value, pairs } of cases) {
				const {
					operations: [compiled],
				} = yield* importOpenApi(
					document({
						"/search": {
							get: {
								operationId: "search",
								parameters: [{ name: "tags", in: "query", required: true, ...definition }],
								responses: OK,
							},
						},
					}),
				)
				if (compiled === undefined) {
					throw new Error(`Expected a compiled tool for ${label}.`)
				}
				const args = value === undefined ? {} : { query: { tags: value } }
				expect(compile(compiled.input_schema).check(args), label).toBe(true)
				const built = yield* Effect.result(buildRequest(compiled, args, BASE))
				if (pairs === null) {
					expect(built, label).toMatchObject({
						_tag: "Failure",
						failure: {
							_tag: "OpenApiRequestError",
							reason: "unsupported_value",
							parameter: "tags",
						},
					})
				} else if (Result.isSuccess(built)) {
					expect(Array.from(new URL(built.success.url).searchParams), label).toEqual(pairs)
				} else {
					throw new Error(`${label} did not serialize.`, { cause: built.failure })
				}
			}
		}),
	)

	it.effect("validates the destination and all literal path segments", () =>
		Effect.gen(function* () {
			for (const path of ["/invoices//latest", "/invoices/line;version"]) {
				expect(
					yield* reasonOf(buildRequest({ ...operation(), path, parameters: [] }, {}, BASE)),
				).toBe("unsafe_path")
			}
			expect(
				yield* reasonOf(buildRequest(operation(), { path: { id: "1" } }, "https://api.internal")),
			).toBe("invalid_base_url")
		}),
	)

	it.effect("encodes a path argument so it stays one segment, and refuses one that would not", () =>
		Effect.gen(function* () {
			const request = yield* buildRequest(operation(), { path: { id: "a b" } }, BASE)
			expect(request.url).toBe("https://api.example.com/v1/items/a%20b")
			for (const id of ["..", ".", "a/b", String.raw`a\b`, "a;b", ""]) {
				expect(yield* reasonOf(buildRequest(operation(), { path: { id } }, BASE))).toBe(
					"unsafe_path",
				)
			}
		}),
	)

	it.effect("stays on the base URL's origin and under its path", () =>
		Effect.gen(function* () {
			const request = yield* buildRequest(
				operation({ path: "/a", parameters: [] }),
				{},
				"https://api.example.com/v1/",
			)
			expect(request.url).toBe("https://api.example.com/v1/a")
			expect(
				yield* reasonOf(buildRequest(operation(), { path: { id: "1" } }, "http://api.example.com")),
			).toBe("invalid_base_url")
		}),
	)

	it.effect("serializes query parameters by style", () =>
		Effect.gen(function* () {
			const request = yield* buildRequest(
				operation({
					path: "/search",
					parameters: [
						parameter("tags", "query"),
						parameter("ids", "query", { explode: false }),
						parameter("filter", "query", { style: "deepObject", explode: true }),
						parameter("pipes", "query", { style: "pipeDelimited", explode: false }),
						parameter("payload", "query", { style: "json", required: true }),
					],
				}),
				{
					query: {
						tags: ["a", "b"],
						ids: [1, 2],
						filter: { status: "open" },
						pipes: ["x", "y"],
						payload: null,
					},
				},
				BASE,
			)
			expect(new URL(request.url).search).toBe(
				"?tags=a&tags=b&ids=1,2&filter%5Bstatus%5D=open&pipes=x%7Cy&payload=null",
			)
		}),
	)

	it.effect("sends only what the operation declares", () =>
		Effect.gen(function* () {
			expect(
				yield* reasonOf(
					buildRequest(operation(), { path: { id: "1" }, query: { other: 1 } }, BASE),
				),
			).toBe("invalid_arguments")
			expect(
				yield* reasonOf(buildRequest(operation(), { path: { id: "1" }, extra: 1 }, BASE)),
			).toBe("invalid_arguments")
			expect(
				yield* reasonOf(buildRequest(operation(), { path: { id: "1" }, body: {} }, BASE)),
			).toBe("invalid_arguments")
			expect(yield* reasonOf(buildRequest(operation(), {}, BASE))).toBe("missing_argument")
		}),
	)

	it.effect("never sends a credential or transport header, even one the operation declares", () =>
		Effect.gen(function* () {
			const request = yield* buildRequest(
				operation({
					path: "/a",
					parameters: [
						parameter("Authorization", "header"),
						parameter("Host", "header"),
						parameter("X-Trace", "header"),
					],
				}),
				{ headers: { Authorization: "Bearer x", Host: "evil.example.com", "X-Trace": "t" } },
				BASE,
			)
			expect(requestOf(request, []).headers.get("X-Trace")).toBe("t")
			expect(requestOf(request, []).headers.get("user-agent")).toBe(OPENAPI_USER_AGENT)
			expect(request.headers).toEqual([
				["x-trace", "t"],
				[
					"accept",
					"application/json, text/*;q=0.9, application/*;q=0.8, application/octet-stream;q=0",
				],
			])
		}),
	)

	it.effect("sends a JSON body with the declared content type", () =>
		Effect.gen(function* () {
			const request = yield* buildRequest(
				operation({
					method: "post",
					path: "/items",
					parameters: [],
					body: { content_type: "application/merge-patch+json", required: true },
				}),
				{ body: { name: "n" } },
				BASE,
			)
			expect(request.method).toBe("POST")
			expect(request.body).toBe('{"name":"n"}')
			expect(request.headers).toContainEqual(["content-type", "application/merge-patch+json"])
		}),
	)
})
