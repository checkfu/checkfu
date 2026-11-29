import {
	ARCHIVED,
	LISTED,
	ListingStore,
	listingCursor,
	mergeListingChange,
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

// Above twelve rows, the eight bound columns exceed the D1 parameter limit.
const ROWS_PER_STATEMENT = 12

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
		rows.set(key, row === undefined ? change : mergeListingChange(row, change))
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
		...(filter.created_from === undefined ? [] : [sql`created_at >= ${filter.created_from}`]),
		...(filter.created_through === undefined ? [] : [sql`created_at <= ${filter.created_through}`]),
		...(filter.agent_version === undefined
			? []
			: [sql`session_agent_version = ${filter.agent_version}`]),
		...(filter.automation_id === undefined
			? []
			: [sql`session_automation_id = ${filter.automation_id}`]),
		...(filter.memory_store_id === undefined
			? []
			: [
					sql.onDialectOrElse({
						pg: () =>
							sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(session_memory_store_ids::jsonb) AS store_id(value) WHERE store_id.value = ${filter.memory_store_id})`,
						orElse: () =>
							sql`EXISTS (SELECT 1 FROM json_each(session_memory_store_ids) AS store_id WHERE store_id.value = ${filter.memory_store_id})`,
					}),
				]),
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
							Arr.map(
								rows,
								({
									session_agent_version,
									session_automation_id,
									session_memory_store_ids,
									...row
								}) => ({
									...row,
									session_agent_version: session_agent_version ?? null,
									session_automation_id: session_automation_id ?? null,
									session_memory_store_ids:
										session_memory_store_ids === undefined
											? null
											: JSON.stringify(session_memory_store_ids),
								}),
							),
						)} ON CONFLICT (kind, id) DO UPDATE SET status = CASE WHEN excluded.status > listing.status THEN excluded.status ELSE listing.status END,
						agent_id = COALESCE(excluded.agent_id, listing.agent_id),
						session_agent_version = COALESCE(excluded.session_agent_version, listing.session_agent_version),
						session_automation_id = COALESCE(excluded.session_automation_id, listing.session_automation_id),
						session_memory_store_ids = COALESCE(excluded.session_memory_store_ids, listing.session_memory_store_ids)`,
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
