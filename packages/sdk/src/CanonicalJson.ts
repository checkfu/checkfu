import type * as Schema from "effect/Schema"

const isPlainObject = (value: unknown): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

// An ordinary object's integer keys enumerate numerically even after sorting.
const sortedKeys: ProxyHandler<Schema.JsonObject> = {
	ownKeys: (entry) => Object.keys(entry).sort(),
}

export const canonicalJson = (
	value: unknown,
	rewrite: (entry: Schema.JsonObject) => Schema.JsonObject = (entry) => entry,
): string =>
	JSON.stringify(value, (_key, entry: unknown) =>
		isPlainObject(entry)
			? new Proxy(Object.fromEntries(Object.entries(rewrite(entry))), sortedKeys)
			: entry,
	) ?? "null"
