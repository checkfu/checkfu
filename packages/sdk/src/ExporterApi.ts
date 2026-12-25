import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as HttpApiSchema from "effect/http-api/HttpApiSchema"
import * as OpenApi from "effect/http-api/OpenApi"
import * as Schema from "effect/Schema"
import { HandlerErrors, BodyErrors } from "./ApiErrorSchemas.ts"
import { MAX_TRACE_EXPORTERS } from "./Limits.ts"
import { ExporterConfig, ExportResult, ExportHeaders } from "./Traces.ts"

const ExporterId = Schema.String.check(
	Schema.isPattern(/^otel_[0-9a-f]{24}$/u, { expected: "an exporter ID" }),
)
const exporterParams = {
	exporter_id: ExporterId.annotate({ description: "The trace exporter ID." }),
}
const ExporterResource = Schema.Struct({
	...ExporterConfig.fields,
	id: ExporterId,
	created_at: Schema.DateTimeUtc,
	last_delivery: Schema.NullOr(ExportResult),
})
export const ExporterApi = HttpApiGroup.make("otel_exporters")
	.add(
		HttpApiEndpoint.post("create", "/v1/otel_exporters", {
			payload: Schema.Struct({
				...ExporterConfig.fields,
				headers: Schema.optionalKey(
					ExportHeaders.annotate({
						"x-forge-sensitive": true,
						description: "Collector headers, sealed on creation and never returned.",
					}),
				),
			}),
			success: ExporterResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a trace exporter")
			.annotate(
				OpenApi.Description,
				`Create a trace exporter for this workspace, which can have ${MAX_TRACE_EXPORTERS}. Delivery credentials are never returned.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "otelExporters",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "otel_exporters", endpoint: "create" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Export completed turn traces to a collector" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/otel_exporters/:exporter_id", {
			params: exporterParams,
			success: Schema.Struct({ id: ExporterId, deleted: Schema.Boolean }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a trace exporter")
			.annotate(
				OpenApi.Description,
				"Delete a trace exporter for this workspace. Delivery credentials are never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "otelExporters",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "otel_exporters", endpoint: "delete" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Export completed turn traces to a collector" },
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/otel_exporters", {
			success: Schema.Struct({ data: Schema.Array(ExporterResource) }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List trace exporters")
			.annotate(
				OpenApi.Description,
				"List trace exporters for this workspace. Delivery credentials are never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "otelExporters",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "otel_exporters", endpoint: "list" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Export completed turn traces to a collector" },
			}),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/v1/otel_exporters/:exporter_id", {
			params: exporterParams,
			success: ExporterResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a trace exporter")
			.annotate(
				OpenApi.Description,
				"Retrieve a trace exporter for this workspace. Delivery credentials are never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "otelExporters",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "otel_exporters", endpoint: "retrieve" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Export completed turn traces to a collector" },
			}),
	)
	.add(
		HttpApiEndpoint.post("test", "/v1/otel_exporters/:exporter_id/test", {
			params: exporterParams,
			success: ExportResult,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Send a single test span")
			.annotate(
				OpenApi.Description,
				"Send a single test span for this workspace. Delivery credentials are never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "otelExporters",
				"x-forge-method-name": "test",
				"x-checkfu-endpoint": { group: "otel_exporters", endpoint: "test" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Export completed turn traces to a collector" },
			}),
	)
