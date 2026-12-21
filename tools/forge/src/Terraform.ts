import * as Schema from "effect/Schema"

const Body = Schema.Struct({
	content: Schema.Struct({
		"application/json": Schema.Struct({
			schema: Schema.Struct({
				properties: Schema.Record(
					Schema.String,
					Schema.Struct({ type: Schema.optionalKey(Schema.String) }),
				),
				required: Schema.optionalKey(Schema.Array(Schema.String)),
			}),
		}),
	}),
})
const operation = Schema.Struct({ requestBody: Schema.optionalKey(Body) })
const document = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			paths: Schema.Record(
				Schema.String,
				Schema.Struct({
					post: Schema.optionalKey(Schema.Unknown),
					get: Schema.optionalKey(Schema.Unknown),
					delete: Schema.optionalKey(Schema.Unknown),
				}),
			),
		}),
	),
)
const input = Schema.decodeUnknownSync(operation)
const resources = [
	"agent",
	"environment",
	"automation",
	"memory_store",
	"webhook",
	"api_key",
] as const

export const terraformResources = (json: string) => {
	const { paths } = document(json)
	const definitions = resources.map((name) => {
		const path = "/v1/" + name + "s"
		const item = path + "/{" + name + "_id}"
		const create = input(paths[path]?.post).requestBody?.content["application/json"].schema
		const resource = paths[item]
		const archive = paths[item + "/archive"]?.post !== undefined
		if (!create || resource?.get === undefined || (!archive && resource.delete === undefined)) {
			throw new Error("Missing resource lifecycle for " + path)
		}
		const update =
			resource.post === undefined
				? undefined
				: input(resource.post).requestBody?.content["application/json"].schema.properties
		const fields = Object.entries(create.properties).map(([key, property]) => ({
			key,
			kind:
				key === "model" || key === "agent"
					? "reference"
					: property.type === "string"
						? "string"
						: "json",
			required: create.required?.includes(key) ?? false,
			replace: update?.[key] === undefined,
		}))
		return {
			name,
			path,
			archive,
			guard: update?.["version"] ? "version" : update?.["revision"] ? "revision" : "",
			secret: name === "webhook" ? "signing_secret" : name === "api_key" ? "secret" : "",
			fields,
		}
	})
	return { relativePath: "tools/terraform/resources.json", content: JSON.stringify(definitions) }
}
