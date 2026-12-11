export type SqlBinding = string | number | null | Uint8Array

export type SqlCellValue = string | number | bigint | null | Uint8Array | ArrayBuffer | undefined
export type SqlRow = Readonly<Record<string, SqlCellValue>>

export interface DoSql {
	readonly exec: (query: string, ...bindings: ReadonlyArray<SqlBinding>) => Iterable<SqlRow>
	readonly transaction: <A>(run: () => A) => A
}

export interface DurableObjectSqlLike {
	readonly sql: {
		readonly exec: (query: string, ...bindings: ReadonlyArray<unknown>) => Iterable<SqlRow>
	}
	readonly transactionSync: <A>(run: () => A) => A
}

export const wrapDurableObjectSql = (storage: DurableObjectSqlLike): DoSql => ({
	exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
	transaction: (run) => storage.transactionSync(run),
})

export const sqlAll = (sql: DoSql, query: string, ...bindings: ReadonlyArray<SqlBinding>) =>
	Array.from(sql.exec(query, ...bindings))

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

export const rowString = (row: SqlRow, key: string): string => {
	const value = field(row, key)
	if (typeof value === "string") {
		return value
	}
	throw new Error(`Expected string column "${key}", got ${typeof value}`)
}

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
