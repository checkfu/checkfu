import {
	ARCHIVED,
	LISTED,
	ListingStore,
	listingCursor,
	parseListingCursor,
} from "@checkfu/domain/Listing/ListingStore"
import type {
	ListingChange,
	ListingFilter,
	ListingPosition,
} from "@checkfu/domain/Listing/ListingStore"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"

const ROWS_PER_STATEMENT = 20

interface Row {
	readonly id: string
	readonly created_at: number | string | bigint
}

const entryOf = ({ id, created_at }: Row) => ({ id, created_at: Number(created_at) })

const merged = (changes: ReadonlyArray<ListingChange>): ReadonlyArray<ListingChange> => {
	const rows = new Map<string, ListingChange>()
	for (const change of changes) {
		const key = `${change.kind}/${change.id}`
		const row = rows.get(key)
		rows.set(
			key,
			row === undefined
				? change
				: {
						...row,
						agent_id: change.agent_id ?? row.agent_id,
						status: change.status > row.status ? change.status : row.status,
					},
		)
	}
	return [...rows.values()]
}

export const listingPage = (
	sql: SqlClient.SqlClient,
	filter: ListingFilter,
	after: ListingPosition | undefined,
	limit: number,
) => {
	const order = sql.literal(filter.order === "asc" ? "ASC" : "DESC")
	return sql<Row>`SELECT id, created_at FROM listing WHERE ${sql.and([
		sql`kind = ${filter.kind}`,
		sql.literal(filter.include_archived ? `status <= ${ARCHIVED}` : `status = ${LISTED}`),
		...(filter.agent_id === null ? [] : [sql`agent_id = ${filter.agent_id}`]),
		...(after === undefined
			? []
			: [
					sql`(created_at, id) ${sql.literal(filter.order === "asc" ? ">" : "<")} (${after.created_at}, ${after.id})`,
				]),
	])} ORDER BY created_at ${order}, id ${order} LIMIT ${limit}`
}

export const makeSqlListingStore = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	return ListingStore.of({
		record: (changes) =>
			Effect.orDie(
				Effect.forEach(
					Arr.chunksOf(merged(changes), ROWS_PER_STATEMENT),
					(rows) =>
						sql`INSERT INTO listing ${sql.insert(
							Arr.map(rows, ({ kind, id, created_at, agent_id, status }) => ({
								kind,
								id,
								created_at,
								agent_id,
								status,
							})),
						)} ON CONFLICT (kind, id) DO UPDATE SET status = CASE WHEN excluded.status > listing.status THEN excluded.status ELSE listing.status END, agent_id = COALESCE(excluded.agent_id, listing.agent_id)`,
					{ discard: true },
				),
			),
		page: (filter, { after, take }) =>
			Effect.orDie(
				Effect.map(
					listingPage(
						sql,
						filter,
						after === undefined ? undefined : parseListingCursor(after),
						take + 1,
					),
					(rows) => {
						const page = rows.slice(0, take).map(entryOf)
						const last = page.at(-1)
						return {
							entries: page,
							cursor: rows.length > take && last !== undefined ? listingCursor(last) : null,
						}
					},
				),
			),
		get: (kind, id) =>
			Effect.orDie(
				Effect.map(
					sql<Row>`SELECT id, created_at FROM listing WHERE kind = ${kind} AND id = ${id} AND status = ${sql.literal(String(LISTED))} LIMIT 1`,
					(rows) => {
						const row = rows[0]
						return row === undefined ? null : entryOf(row)
					},
				),
			),
	})
})

export const SqlListingStore = Layer.effect(ListingStore, makeSqlListingStore)
