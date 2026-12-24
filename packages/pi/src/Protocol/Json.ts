import type * as Schema from "effect/Schema"

/** Whether a JSON value is an object that is not an array. */
export const isJsonObject = (value: unknown): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

/** Whether a JSON value is an array. */
export const isJsonArray = (value: Schema.Json | undefined): value is Schema.JsonArray =>
	Array.isArray(value)
