import { OpenApiPreview } from "@checkfu/api/OpenApi/Preview"
import { MAX_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"

export const OpenApiSourceKind = Schema.Literals(["json", "url"])
export const OpenApiSourceFields = Schema.Struct({
	name: Schema.String,
	source: OpenApiSourceKind,
	address: Schema.String,
	json: Schema.String,
	base: Schema.String,
	operationIds: Schema.String,
})

const systemError = "Operations could not be previewed. Try again."
const decode = Schema.decodeUnknownSync(OpenApiPreview)
const readDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

const loadPreview = async (
	{ name, source, address, json, base, operationIds }: typeof OpenApiSourceFields.Type,
	signal: AbortSignal,
) => {
	if (source === "json" && new TextEncoder().encode(json).byteLength > MAX_OPENAPI_DOCUMENT_BYTES) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const operations = operationIds
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean)
	const document = source === "json" ? readDocument(json) : undefined
	if (document?._tag === "None") {
		throw new Error("Enter a JSON OpenAPI document.")
	}
	const body = JSON.stringify({
		type: "openapi_toolset",
		name: name.trim(),
		...(document?._tag === "Some"
			? { document: document.value }
			: { document_url: address.trim() }),
		...(base.trim() === "" ? {} : { base_url: base.trim() }),
		...(operations.length === 0 ? {} : { include: { operations } }),
	})
	if (new TextEncoder().encode(body).byteLength > MAX_OPENAPI_DOCUMENT_BYTES + 16 * 1024) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const response = await fetch("/dashboard/openapi-preview", {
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
