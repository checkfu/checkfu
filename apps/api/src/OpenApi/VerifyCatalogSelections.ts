import { customToolFaults } from "@checkfu/harnesses/openapi"
import { apiSetup, openApi } from "@checkfu/integrations/api"
import { catalog } from "@checkfu/integrations/catalog"
import * as Effect from "effect/Effect"
import { previewOpenApiToolset } from "../Http/OpenApiTools.ts"
import { CustomToolFaults, OpenApiImporter } from "../Http/ToolSchemas.ts"
import { importOpenApi } from "./OpenApiImport.ts"

const auditAll = process.argv.includes("--all")
const entries = catalog.flatMap(({ id }) => {
	const setup = apiSetup(id)
	if (!setup?.documentUrl || (!auditAll && !setup.documentOperations)) {
		return []
	}
	return [{ id, setup, documentUrl: setup.documentUrl, operations: setup.documentOperations }]
})

if (entries.length === 0) {
	throw new Error("No linked OpenAPI operation selections in the installed catalog")
}

const results = await Effect.runPromise(
	Effect.forEach(
		entries,
		({ id, setup, documentUrl, operations }) =>
			Effect.gen(function* () {
				const settings = Object.fromEntries(
					setup.settings.flatMap(({ id, secret, default: fallback, placeholder, choices }) => {
						const choice = choices?.find(({ surfaces }) => !surfaces || surfaces.includes("api"))
						const value = fallback ?? placeholder ?? choice?.value
						return secret === true || value === undefined ? [] : [[id, value]]
					}),
				)
				// Preview can read the server from the document when settings are incomplete.
				const base = yield* Effect.try({
					try: () => openApi(id, settings)?.baseUrl,
					catch: () => null,
				}).pipe(Effect.orElseSucceed(() => null))
				const preview = yield* previewOpenApiToolset({
					type: "openapi_toolset",
					name: id,
					document_url: documentUrl,
					...(base ? { base_url: base } : {}),
					...(operations === undefined
						? {}
						: {
								include: {
									operations: [...operations],
									...(setup.documentPathItem === undefined
										? {}
										: { path_item: setup.documentPathItem }),
									...(setup.documentOmitQueryParameters === undefined
										? {}
										: { omit_query_parameters: setup.documentOmitQueryParameters }),
									...(setup.documentResponseSchemas === false ? { response_schemas: false } : {}),
								},
							}),
				})
				const imported = preview.ok
					? preview.toolset.operations.map((operation) => operation.name)
					: []
				const passed =
					preview.ok &&
					(operations === undefined
						? imported.length > 0
						: imported.length === operations.length &&
							operations.every((name) => imported.includes(name)))
				return {
					id,
					documentUrl,
					operations,
					imported,
					passed,
					detail: preview.ok ? undefined : preview.message,
				}
			}),
		{ concurrency: 2 },
	).pipe(
		Effect.annotateLogs("request_id", "req_catalog_openapi_selection"),
		Effect.provideService(OpenApiImporter, importOpenApi),
		Effect.provideService(CustomToolFaults, (tools, taken) =>
			Effect.sync(() => customToolFaults(tools, taken)),
		),
	),
)

for (const result of results) {
	process.stdout.write(JSON.stringify(result) + "\n")
}
process.exitCode = results.every(({ passed }) => passed) ? 0 : 1
