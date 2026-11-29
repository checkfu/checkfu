import { readFileSync } from "node:fs"
import type { OpenApiOperation, OpenApiParameter } from "@checkfu/sdk/Schemas"
import { OpenApiOperation as OperationSchema } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { importOpenApi } from "../src/OpenApi/OpenApiImport.ts"
import { buildRequest } from "../src/OpenApi/OpenApiRequest.ts"

const BASE = "https://api.example.com/v1"
const OK = { "200": { description: "ok" } }

const document = (
	paths: Schema.JsonObject,
	components?: Schema.JsonObject,
	openapi = "3.1.0",
): Schema.JsonObject => ({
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

	it.effect("refuses documents it cannot read", () =>
		Effect.gen(function* () {
			expect(yield* reasonOf(importOpenApi({ swagger: "2.0", paths: {} }))).toBe(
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

	it.effect("imports the Checkfu API's own document", () =>
		Effect.gen(function* () {
			const text = readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8")
			const read = yield* importOpenApi(text, undefined, { maxOperations: 1000 })
			expect(read.operations.length).toBeGreaterThan(50)
			expect(read.operations.every(isOperation)).toBe(true)
		}),
	)
})

describe("buildRequest", () => {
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
					],
				}),
				{
					query: {
						tags: ["a", "b"],
						ids: [1, 2],
						filter: { status: "open" },
						pipes: ["x", "y"],
					},
				},
				BASE,
			)
			expect(new URL(request.url).search).toBe(
				"?tags=a&tags=b&ids=1,2&filter%5Bstatus%5D=open&pipes=x%7Cy",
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
			expect(request.headers).toEqual([
				["x-trace", "t"],
				["accept", "application/json"],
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
