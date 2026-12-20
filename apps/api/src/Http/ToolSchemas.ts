import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import type { OpenApiSelection } from "@checkfu/sdk/Schemas"
import type { OpenApiImportError, OpenApiImported, OpenApiImportOptions } from "@checkfu/pi/openapi"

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

/** Whether a reply holds JSON that a schema accepts, and if not, why. */
export type JsonReplyGrade =
	| { readonly status: "valid" }
	| { readonly status: "invalid"; readonly errors: ReadonlyArray<string> }

/** The session host could not check the reply now; it is asked again later. */
export interface JsonReplyUngradable {
	readonly _tag: "JsonReplyUngradable"
}

/** Checks a reply against a JSON Schema in the session host Worker, which holds the schema compiler. */
export const JsonReplyGrader = Context.Reference<
	(reply: string, schema: Schema.JsonObject) => Effect.Effect<JsonReplyGrade, JsonReplyUngradable>
>("@checkfu/api/JsonReplyGrader", {
	defaultValue: () => () => Effect.fail({ _tag: "JsonReplyUngradable" }),
})
