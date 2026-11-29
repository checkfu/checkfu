import type * as Schema from "effect/Schema"

const isPlainObject = (value: unknown): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export const canonicalJson = (
	value: unknown,
	rewrite: (entry: Schema.JsonObject) => Schema.JsonObject = (entry) => entry,
): string =>
	JSON.stringify(value, (_key, entry: unknown) =>
		isPlainObject(entry)
			? Object.fromEntries(
					Object.entries(rewrite(entry)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: entry,
	) ?? "null"
