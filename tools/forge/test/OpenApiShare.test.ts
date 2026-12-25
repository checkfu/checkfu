import { statSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { exportDeterministicOpenApiJson } from "../src/OpenApiExport.ts"
import { shareOpenApiSchemas } from "../src/OpenApiShare.ts"

const MAX_PUBLISHED_BYTES = 2_300_000

const isList = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value)
const isReference = Schema.is(Schema.Struct({ $ref: Schema.String }))

const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			paths: Schema.JsonObject,
			webhooks: Schema.JsonObject,
			components: Schema.Struct({
				schemas: Schema.Record(Schema.String, Schema.Json),
				responses: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
			}),
		}),
	),
)

it(
	"publishes every operation and schema the API declares, with the shared ones written once",
	{
		timeout: 60_000,
	},
	() => {
		const source = exportDeterministicOpenApiJson()
		const declared = decode(source)
		const published = decode(shareOpenApiSchemas(source))
		const { schemas, responses = {} } = published.components
		const referred = (value: Schema.Json | undefined): Schema.Json | undefined => {
			if (!isReference(value)) {
				return value
			}
			const [kind, name = ""] = value.$ref.split("/").slice(-2)
			return referred(kind === "responses" ? responses[name] : schemas[name])
		}
		/** Where what the document says once its references are read differs from what the API declares. */
		const differences = (
			at: string,
			wanted: Schema.Json | undefined,
			found: Schema.Json | undefined,
		): ReadonlyArray<string> => {
			const read = isReference(wanted) ? found : referred(found)
			if (
				typeof wanted !== "object" ||
				wanted === null ||
				typeof read !== "object" ||
				read === null ||
				isList(wanted) !== isList(read)
			) {
				return wanted === read ? [] : [at]
			}
			const [left, right] = [Object.entries(wanted), new Map(Object.entries(read))]
			return left.length === right.size
				? left.flatMap(([key, value]) => differences(`${at}/${key}`, value, right.get(key)))
				: [at]
		}
		expect(Object.keys(responses)).toContain("NotFoundError")
		expect(schemas).toHaveProperty("SessionResource")
		expect(differences("paths", declared.paths, published.paths)).toEqual([])
		expect(
			Object.entries(declared.components.schemas).flatMap(([name, schema]) =>
				differences(name, schema, schemas[name]),
			),
		).toEqual([])
		expect(published.webhooks).toEqual(declared.webhooks)
	},
)

it("keeps the published document small enough to read", () => {
	const { size } = statSync(new URL("../../../openapi.json", import.meta.url))
	expect(size).toBeLessThan(MAX_PUBLISHED_BYTES)
})
