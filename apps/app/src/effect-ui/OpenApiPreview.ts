import { OpenApiPreview } from "@checkfu/api/OpenApi/Preview"
import { MAX_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import { Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { dashboardFetch } from "../dashboard-fetch.ts"
import { refuseOtherKey } from "../other-key.ts"

export const OpenApiSourceKind = Schema.Literals(["json", "url"])
export const OpenApiSourceFields = Schema.Struct({
	name: Schema.String,
	source: OpenApiSourceKind,
	address: Schema.String,
	json: Schema.String,
	base: Schema.String,
	operationIds: Schema.String,
	responseSchemas: Schema.optionalKey(Schema.Boolean),
	pathItem: Schema.optional(Schema.Struct({ path: Schema.String, openapi: Schema.String })),
	omitQueryParameters: Schema.optional(Schema.Array(Schema.String)),
})

const systemError = "Operations could not be previewed. Try again."
const decode = Schema.decodeUnknownSync(OpenApiPreview)
const readJsonDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

const readDocument = async (text: string): Promise<Schema.JsonObject> => {
	const json = readJsonDocument(text)
	if (json._tag === "Some") {
		return json.value
	}
	try {
		const { parseYamlMapping } = await import("@checkfu/authoring/yaml")
		return parseYamlMapping(text)
	} catch {
		throw new Error("Enter an OpenAPI document in JSON or YAML.")
	}
}

const loadPreview = async (
	{
		name,
		source,
		address,
		json,
		base,
		operationIds,
		responseSchemas,
		pathItem,
		omitQueryParameters,
	}: typeof OpenApiSourceFields.Type,
	signal: AbortSignal,
) => {
	if (source === "json" && new TextEncoder().encode(json).byteLength > MAX_OPENAPI_DOCUMENT_BYTES) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const operations = operationIds
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean)
	const document = source === "json" ? await readDocument(json) : undefined
	const body = JSON.stringify({
		type: "openapi_toolset",
		name: name.trim(),
		...(document === undefined ? { document_url: address.trim() } : { document }),
		...(base.trim() === "" ? {} : { base_url: base.trim() }),
		...(operations.length === 0
			? {}
			: {
					include: {
						operations,
						...(pathItem === undefined ? {} : { path_item: pathItem }),
						...(omitQueryParameters === undefined
							? {}
							: { omit_query_parameters: omitQueryParameters }),
						...(responseSchemas === false ? { response_schemas: false } : {}),
					},
				}),
	})
	if (new TextEncoder().encode(body).byteLength > MAX_OPENAPI_DOCUMENT_BYTES + 16 * 1024) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const response = await dashboardFetch("/dashboard/openapi-preview", {
		method: "POST",
		body,
		headers: { "content-type": "application/json" },
		credentials: "same-origin",
		redirect: "error",
		signal,
	})
	if (response.status === 401) {
		throw new Error("Sign in again to preview operations.")
	}
	refuseOtherKey(response)
	if (response.status === 413) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const value: unknown = await response.json().catch(() => null)
	if (value === null) {
		throw new Error(systemError)
	}
	return decode(value)
}

export class PreviewOpenApi extends Query.Service<PreviewOpenApi>()("dashboard/PreviewOpenApi", {
	args: Schema.Struct({ ...OpenApiSourceFields.fields, attempt: Schema.Int }),
	success: OpenApiPreview,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((fields) =>
		Effect.tryPromise({
			try: (signal) => loadPreview(fields, signal),
			catch: (error) =>
				error instanceof Error && error.name === "Error" ? error.message : systemError,
		}),
	)
}
