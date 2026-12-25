/** Parameter binding types supported by Durable Object SQLite queries. */
export type SqlBinding = string | number | null | Uint8Array

/** Raw cell value types returned by Durable Object SQLite cursors. */
type SqlCellValue = string | number | bigint | null | Uint8Array | ArrayBuffer | undefined
/** Single decoded row object keyed by SQL column name. */
export type SqlRow = Readonly<Record<string, SqlCellValue>>

/** Minimal synchronous SQLite execution and transaction interface used by DO stores. */
export interface DoSql {
	readonly databaseSize?: number | undefined
	readonly exec: (query: string, ...bindings: ReadonlyArray<SqlBinding>) => Iterable<SqlRow>
	readonly transaction: <A>(run: () => A) => A
}

/** Structural subset of Cloudflare `DurableObjectStorage` required to wrap SQLite access. */
export interface DurableObjectSqlLike {
	readonly sql: {
		readonly databaseSize?: number | undefined
		readonly exec: (query: string, ...bindings: ReadonlyArray<unknown>) => Iterable<SqlRow>
	}
	readonly transactionSync: <A>(run: () => A) => A
}

/** Adapts Cloudflare `DurableObjectStorage` into the store-facing `DoSql` interface. */
export const wrapDurableObjectSql = (storage: DurableObjectSqlLike): DoSql => ({
	get databaseSize() {
		return storage.sql.databaseSize
	},
	exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
	transaction: (run) => storage.transactionSync(run),
})

/** Executes a SQL query and materializes all returned rows into an array. */
export const sqlAll = (sql: DoSql, query: string, ...bindings: ReadonlyArray<SqlBinding>) =>
	Array.from(sql.exec(query, ...bindings))

/**
 * Matches rows whose `column` holds the bound text anywhere, ignoring ASCII case. A Durable Object
 * refuses a LIKE or GLOB pattern over 50 bytes, so text a caller chose never becomes one.
 */
export const containsText = (column: string): string => `instr(lower(${column}), lower(?)) > 0`

/** Executes a SQL query and returns the first row or `undefined` when empty. */
export const sqlOne = (
	sql: DoSql,
	query: string,
	...bindings: ReadonlyArray<SqlBinding>
): SqlRow | undefined => {
	for (const row of sql.exec(query, ...bindings)) {
		return row
	}
	return undefined
}

const field = (row: SqlRow, key: string): SqlCellValue => row[key]

/** Reads a required string column from a SQLite row, throwing on type mismatch. */
export const rowString = (row: SqlRow, key: string): string => {
	const value = field(row, key)
	if (typeof value === "string") {
		return value
	}
	throw new Error(`Expected string column "${key}", got ${typeof value}`)
}

/** Reads a nullable string column from a SQLite row, normalizing `undefined` to `null`. */
export const rowNullableString = (row: SqlRow, key: string): string | null => {
	const value = field(row, key)
	if (value === null || value === undefined) {
		return null
	}
	if (typeof value === "string") {
		return value
	}
	throw new Error(`Expected nullable string column "${key}", got ${typeof value}`)
}

/** Reads a required numeric column from a SQLite row, converting `bigint` values to `number`. */
export const rowNumber = (row: SqlRow, key: string): number => {
	const value = field(row, key)
	if (typeof value === "number") {
		return value
	}
	if (typeof value === "bigint") {
		return Number(value)
	}
	throw new Error(`Expected numeric column "${key}", got ${typeof value}`)
}

/** Reads a nullable numeric column from a SQLite row, normalizing `undefined` to `null`. */
export const rowNullableNumber = (row: SqlRow, key: string): number | null => {
	const value = field(row, key)
	if (value === null || value === undefined) {
		return null
	}
	if (typeof value === "number") {
		return value
	}
	if (typeof value === "bigint") {
		return Number(value)
	}
	throw new Error(`Expected nullable numeric column "${key}", got ${typeof value}`)
}

/** Reads a required binary `BLOB` column from a SQLite row as a `Uint8Array`. */
export const rowBytes = (row: SqlRow, key: string): Uint8Array => {
	const value = field(row, key)
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
	}
	if (typeof value === "object" && value !== null && "byteLength" in value) {
		return new Uint8Array(value)
	}
	throw new Error(`Expected binary column "${key}", got ${typeof value}`)
}
