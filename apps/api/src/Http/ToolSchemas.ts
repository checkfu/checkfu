import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import type { OpenApiSelection } from "@checkfu/sdk/Schemas"
import type {
	OpenApiImportError,
	OpenApiImported,
	OpenApiImportOptions,
} from "@checkfu/cloudflare-harnesses/openapi"

export interface CustomToolsUncheckable {
	readonly _tag: "CustomToolsUncheckable"
}

export const CustomToolFaults = Context.Reference<
	(
		tools: ReadonlyArray<{ readonly name: string; readonly input_schema: Schema.JsonObject }>,
		taken: ReadonlyArray<string>,
	) => Effect.Effect<ReadonlyArray<string | null>, CustomToolsUncheckable>
>("@checkfu/api/CustomToolFaults", {
	defaultValue: () => () => Effect.fail({ _tag: "CustomToolsUncheckable" }),
})

export interface OpenApiImportUnavailable {
	readonly _tag: "OpenApiImportUnavailable"
}

export const OpenApiImporter = Context.Reference<
	(
		document: string | Schema.JsonObject,
		include: OpenApiSelection | undefined,
		options: OpenApiImportOptions,
	) => Effect.Effect<OpenApiImported, OpenApiImportError | OpenApiImportUnavailable>
>("@checkfu/api/OpenApiImporter", {
	defaultValue: () => () => Effect.fail({ _tag: "OpenApiImportUnavailable" }),
})
