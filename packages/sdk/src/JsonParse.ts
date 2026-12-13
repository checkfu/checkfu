export const parseJsonAs = <T>(text: string): T => JSON.parse(text) as T

/** A value `JSON.parse` can return. */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | JsonObject

/** A JSON object. A key it does not have reads as undefined. */
export interface JsonObject {
	readonly [key: string]: JsonValue | undefined
}

/** Parses JSON text; throws a SyntaxError for text that is not JSON. */
export const parseJson = (text: string): JsonValue => JSON.parse(text) as JsonValue

/**
 * A JSON value read as the type the API documents for it. The Promise client does not check
 * responses against their schemas; the Effect client does.
 */
export const jsonAs = <T>(value: JsonValue | undefined): T => value as T

/** Whether a JSON value is an array. */
export const isJsonArray = (value: JsonValue | undefined): value is ReadonlyArray<JsonValue> =>
	Array.isArray(value)

/** Whether a value is an object that is not an array, read as JSON. */
export const isJsonObject = (value: unknown): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)
