import { readdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { SQLOutputValue } from "node:sqlite"
import { types } from "node:util"
import { deserialize } from "node:v8"

export type Json =
	| null
	| string
	| number
	| boolean
	| ReadonlyArray<Json>
	| { readonly [key: string]: Json }

export interface StoredTable {
	readonly sql: string
	readonly rows: ReadonlyArray<{ readonly [column: string]: Json }>
}

// One Durable Object's database: the directory its class's files are in, the schema version its
// migrations reached, and every table's statement and rows.
export interface StoredDatabase {
	readonly directory: string
	readonly schemaVersion: number | null
	readonly tables: Readonly<Record<string, StoredTable>>
}

// A value as JSON holds it: bytes as base64 and integers beyond a double as text.
const jsonValue = (value: unknown): Json => {
	if (ArrayBuffer.isView(value)) {
		return {
			bytes_base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString(
				"base64",
			),
		}
	}
	if (typeof value === "bigint") {
		return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()
	}
	if (types.isMap(value)) {
		return { map: [...value].map(([key, item]) => [jsonValue(key), jsonValue(item)]) }
	}
	if (types.isDate(value)) {
		return { date: value.toISOString() }
	}
	if (Array.isArray(value)) {
		return value.map(jsonValue)
	}
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item)]))
	}
	return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
		? value
		: null
}

// A key-value entry workerd serialized reads back as the value; anything else stays bytes.
const kvValue = (stored: SQLOutputValue | undefined): Json => {
	try {
		return jsonValue(deserialize(stored as Uint8Array))
	} catch {
		return jsonValue(stored)
	}
}

const rowOf = (row: {
	readonly [column: string]: SQLOutputValue
}): { readonly [column: string]: Json } =>
	Object.fromEntries(Object.entries(row).map(([column, value]) => [column, jsonValue(value)]))

// Every Durable Object keeps its rows in one SQLite file. A table of its own holds each kind of
// row, and `_cf_KV` holds the values written through the key-value API, serialized by workerd.
// Read them as the release's code wrote them.
export const storedDatabases = (local: string): ReadonlyArray<StoredDatabase> => {
	return readdirSync(local, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap(({ name }) =>
			readdirSync(join(local, name))
				.filter((file) => /^[0-9a-f]{64}\.sqlite$/u.test(file))
				.map((file) => ({ directory: name, path: join(local, name, file) })),
		)
		.map(({ directory, path }): StoredDatabase => {
			using storage = new DatabaseSync(path, { readOnly: true })
			// Integers are read whole: a timestamp in nanoseconds does not fit a double.
			const all = (sql: string) => {
				const statement = storage.prepare(sql)
				statement.setReadBigInts(true)
				return statement.all()
			}
			const tables = all(
				"SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
			).map(({ name, sql }) => ({ name: String(name), sql: String(sql) }))
			const stored = Object.fromEntries(
				tables.map(({ name, sql }): [string, StoredTable] => {
					const rows =
						name === "_cf_KV"
							? all("SELECT CAST(key AS TEXT) AS key, value FROM _cf_KV ORDER BY key").map(
									({ key, value }) => ({
										key: String(key),
										value: kvValue(value),
									}),
								)
							: all(`SELECT * FROM "${name.replaceAll('"', '""')}"`).map(rowOf)
					return [name, { sql, rows }]
				}),
			)
			const version = stored["schema_meta"]?.rows[0]?.["schema_version"]
			return {
				directory,
				schemaVersion: typeof version === "number" ? version : null,
				tables: stored,
			}
		})
}
