import { readFileSync } from "node:fs"
import { CheckfuApi } from "@checkfu/sdk/Api"
import * as HttpApi from "effect/http-api/HttpApi"
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const Request = Schema.Struct({
	method: Schema.String,
	path: Schema.String,
	query: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
	),
	body: Schema.optionalKey(Schema.Json),
	keyed: Schema.optionalKey(Schema.Literal(true)),
})
const requests = Schema.decodeSync(Schema.fromJsonString(Schema.NonEmptyArray(Request)))(
	readFileSync(new URL("./fixtures/client-requests.json", import.meta.url), "utf8"),
)
const endpoints: Array<HttpApiEndpoint.Top> = []
HttpApi.reflect(CheckfuApi, {
	onGroup: () => undefined,
	onEndpoint: ({ endpoint }) => {
		endpoints.push(endpoint)
	},
})
endpoints.sort((a, b) => a.path.split(":").length - b.path.split(":").length)

const check = (schema: Schema.Top, value: unknown) => {
	Schema.decodeUnknownSync(Schema.make<Schema.Codec<unknown, unknown>>(schema.ast))(value, {
		onExcessProperty: "error",
		errors: "all",
	})
}

it.each(requests)(
	"accepts the client request $method $path",
	({ method, path, query, body, keyed }) => {
		const parts = path.split("/")
		const endpoint = endpoints.find((candidate) => {
			const fields = candidate.path.split("/")
			return (
				candidate.method === method &&
				fields.length === parts.length &&
				fields.every((field, i) => field.startsWith(":") || field === parts[i])
			)
		})
		if (!endpoint) {
			throw new Error(`Missing route: ${method} ${path}`)
		}
		if (endpoint.query) {
			check(endpoint.query, query ?? {})
		} else {
			expect(query ?? {}).toEqual({})
		}
		if (keyed) {
			if (!endpoint.headers) {
				throw new Error("Client relies on an unsupported Idempotency-Key")
			}
			check(endpoint.headers, { "idempotency-key": "client-request" })
		}
		const json = endpoint.payload.get("application/json")
		if (json === undefined) {
			expect(body).toBeUndefined()
		} else {
			check(Schema.Union(json.schemas), body)
		}
	},
)
