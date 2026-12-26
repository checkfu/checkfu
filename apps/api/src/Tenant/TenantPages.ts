import { rowNumber } from "../Sqlite/SqlStorage.ts"
import type { SqlBinding, SqlRow } from "../Sqlite/SqlStorage.ts"

type Order = "asc" | "desc"

/** The number of rows to read, within the bounds of a page. */
export const clampPageLimit = (limit: number | undefined, fallback = 50, max = 200): number =>
	Math.max(1, Math.min(max, Math.floor(limit ?? fallback)))

const splitCursor = (cursor: string | undefined) => {
	const sep = cursor?.indexOf(":") ?? -1
	if (cursor === undefined || sep <= 0) {
		return null
	}
	const created_at = Number(cursor.slice(0, sep))
	return Number.isSafeInteger(created_at) ? { created_at, rest: cursor.slice(sep + 1) } : null
}

/** The position a list cursor names, and null when there is no cursor or it cannot be read. */
export const parsePositionCursor = (
	cursor: string | undefined,
): { readonly created_at: number; readonly id: string } | null => {
	const read = splitCursor(cursor)
	return read === null || read.rest.length === 0
		? null
		: { created_at: read.created_at, id: read.rest }
}

const addAfter = (
	clauses: Array<string>,
	bindings: Array<SqlBinding>,
	column: "id" | "rowid",
	order: Order,
	created_at: number,
	key: string | number,
) => {
	const past = order === "asc" ? ">" : "<"
	clauses.push(`(created_at ${past} ? OR (created_at = ? AND ${column} ${past} ?))`)
	bindings.push(created_at, created_at, key)
}

/** Limits a list ordered by time and ID to the rows after a position. */
export const addAfterPosition = (
	clauses: Array<string>,
	bindings: Array<SqlBinding>,
	order: Order,
	position: { readonly created_at: number; readonly id: string } | null | undefined,
) => {
	if (position !== null && position !== undefined) {
		addAfter(clauses, bindings, "id", order, position.created_at, position.id)
	}
}

/** Limits a list ordered by time and row ID to the rows after its cursor. */
export const addAfterRow = (
	clauses: Array<string>,
	bindings: Array<SqlBinding>,
	order: Order,
	cursor: string | undefined,
) => {
	const read = splitCursor(cursor)
	const rowid = Number(read?.rest)
	if (read !== null && Number.isSafeInteger(rowid)) {
		addAfter(clauses, bindings, "rowid", order, read.created_at, rowid)
	}
}

/** The page in rows ordered by time and ID, read with one row more than the page holds. */
export const positionPage = <A extends { readonly created_at: number; readonly id: string }>(
	rows: ReadonlyArray<SqlRow>,
	limit: number,
	decode: (row: SqlRow) => A,
) => {
	const data = rows.slice(0, limit).map(decode)
	const last = data.at(-1)
	return {
		data,
		next_cursor: rows.length > limit && last !== undefined ? `${last.created_at}:${last.id}` : null,
	}
}

/** The cursor after a row of a list ordered by time and row ID. */
export const rowCursor = (row: SqlRow, rowid: "rowid" | "_rowid"): string =>
	`${rowNumber(row, "created_at")}:${rowNumber(row, rowid)}`

/** The cursor after a page of rows ordered by time and row ID, read with one row more than the page holds. */
export const nextRowCursor = (
	rows: ReadonlyArray<SqlRow>,
	limit: number,
	rowid: "rowid" | "_rowid",
): string | null => {
	const last = rows[limit - 1]
	return rows.length > limit && last !== undefined ? rowCursor(last, rowid) : null
}

/** Text one page reads: with the row that passes it, still under what one call between Durable Objects carries. */
const MAX_PAGE_LENGTH = 8_000_000

interface RowPage {
	readonly rows: ReadonlyArray<SqlRow>
	readonly has_more: boolean
}

/** The rows of a page of up to `limit`, fewer when they hold much text, and whether more follow. */
export const readPage = (cursor: Iterable<SqlRow>, limit: number): RowPage => {
	const rows: Array<SqlRow> = []
	let length = 0
	for (const row of cursor) {
		if (rows.length === limit || length > MAX_PAGE_LENGTH) {
			return { rows, has_more: true }
		}
		rows.push(row)
		for (const value of Object.values(row)) {
			length += typeof value === "string" ? value.length : 0
		}
	}
	return { rows, has_more: false }
}
