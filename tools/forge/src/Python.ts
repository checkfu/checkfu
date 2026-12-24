import * as Schema from "effect/Schema"

const operation = Schema.Struct({
	"x-forge-group-name": Schema.optionalKey(Schema.String),
	"x-forge-method-name": Schema.optionalKey(Schema.String),
	"x-checkfu-idempotent": Schema.optionalKey(Schema.Boolean),
	parameters: Schema.optionalKey(
		Schema.Array(Schema.Struct({ name: Schema.String, in: Schema.String })),
	),
	responses: Schema.Record(
		Schema.String,
		Schema.Struct({ content: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
	),
	requestBody: Schema.optionalKey(
		Schema.Struct({ content: Schema.Record(Schema.String, Schema.Unknown) }),
	),
})
const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			paths: Schema.Record(Schema.String, Schema.Record(Schema.String, operation)),
		}),
	),
)
const snake = (name: string) => name.replaceAll(/[A-Z]/gu, (c) => "_" + c.toLowerCase())
export const pythonClient = (document: string) => {
	const routes = new Map<string, readonly [string, string, string, boolean, boolean]>()
	for (const [path, methods] of Object.entries(decode(document).paths)) {
		for (const [method, op] of Object.entries(methods)) {
			const group = op["x-forge-group-name"]
			const name = op["x-forge-method-name"]
			if (!group || !name) {
				continue
			}
			const key = snake(group + "." + name)
			if (routes.has(key)) {
				throw new Error("Duplicate Python method " + key)
			}
			const stream = Object.values(op.responses).some(
				(r) => r.content?.["text/event-stream"] !== undefined,
			)
			if (op.requestBody && !op.requestBody.content["application/json"]) {
				throw new Error("Unsupported Python body on " + path)
			}
			routes.set(key, [
				method.toUpperCase(),
				path,
				stream ? "stream" : op.requestBody ? "body" : "query",
				op.parameters?.some(
					(p) => p.in === "header" && p.name.toLowerCase() === "idempotency-key",
				) ?? false,
				op["x-checkfu-idempotent"] ?? ["get", "put", "delete"].includes(method),
			])
		}
	}
	return {
		relativePath: "packages/sdk-python/checkfu/routes.json",
		content: JSON.stringify(Object.fromEntries(routes)),
	}
}
