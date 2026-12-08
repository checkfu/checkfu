import {
	ARCHIVED,
	LISTED,
	ListingStore,
	listingCursor,
	mergeListingChanges,
	parseListingCursor,
} from "@checkfu/domain/Listing/ListingStore"
import type { ListingFilter, ListingPosition } from "@checkfu/domain/Listing/ListingStore"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Arr from "effect/Array"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"

const MEMORY_MOUNTS_PER_STATEMENT = 20

interface Row {
	readonly id: string
	readonly created_at: number | string | bigint
}

const entryOf = ({ id, created_at }: Row) => ({ id, created_at: Number(created_at) })

/** Escape a literal substring for a LIKE expression with ESCAPE '!'. */
export const listingContainsPattern = (text: string): string =>
	`%${text.replaceAll(/[!%_]/gu, "!$&")}%`

export const listingPage = (
	sql: SqlClient.SqlClient,
	filter: ListingFilter,
	after: ListingPosition | undefined,
	limit: number,
) => {
	const order = sql.literal(filter.order === "asc" ? "ASC" : "DESC")
	return sql<Row>`SELECT id, created_at FROM listing WHERE ${sql.and([
		sql`kind = ${filter.kind}`,
		...(filter.workspace_id === undefined ? [] : [sql`workspace_id = ${filter.workspace_id}`]),
		sql.literal(filter.include_archived ? `status <= ${ARCHIVED}` : `status = ${LISTED}`),
		...(filter.agent_id === null ? [] : [sql`agent_id = ${filter.agent_id}`]),
		...(filter.agent_version === undefined
			? []
			: [sql`session_agent_version = ${filter.agent_version}`]),
		...(filter.name_contains === undefined
			? []
			: [
					sql`resource_name_search LIKE ${listingContainsPattern(filter.name_contains)} ESCAPE '!'`,
				]),
		...(filter.title_contains === undefined
			? []
			: [
					sql`session_title_search LIKE ${listingContainsPattern(filter.title_contains)} ESCAPE '!'`,
				]),
		...(filter.filename_contains === undefined
			? []
			: [
					sql`file_name_search LIKE ${listingContainsPattern(filter.filename_contains)} ESCAPE '!'`,
				]),
		...(filter.deployment_id === undefined ? [] : [sql`deployment_id = ${filter.deployment_id}`]),
		...(filter.session_id === undefined ? [] : [sql`file_session_id = ${filter.session_id}`]),
		...(filter.trigger_type === undefined ? [] : [sql`run_trigger = ${filter.trigger_type}`]),
		...(filter.has_error === undefined
			? []
			: [sql`COALESCE(run_has_error, 0) = ${Number(filter.has_error)}`]),
		...(filter.run_status === undefined
			? []
			: [
					sql`COALESCE(run_status, CASE run_has_error WHEN 1 THEN 'failed' WHEN 0 THEN 'started' END) = ${filter.run_status}`,
				]),
		...(filter.run_statuses === undefined ? [] : [sql.in("run_status", filter.run_statuses)]),
		...(filter.statuses === undefined ? [] : [sql.in("session_status", filter.statuses)]),
		...(filter.requires_action === undefined
			? []
			: [sql`session_requires_action = ${Number(filter.requires_action)}`]),
		...(filter.memory_store_id === undefined
			? []
			: [
					sql`EXISTS (
			SELECT 1 FROM session_listing_memory WHERE memory_store_id = ${filter.memory_store_id} AND session_id = listing.id
		)`,
				]),
		...(filter.created_from === undefined ? [] : [sql`created_at >= ${filter.created_from}`]),
		...(filter.created_through === undefined ? [] : [sql`created_at <= ${filter.created_through}`]),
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
			Effect.gen(function* () {
				const rows = mergeListingChanges(changes)
				const mounts = rows.flatMap(({ id, memory_store_ids }) =>
					(memory_store_ids ?? []).map((memory_store_id) => ({ session_id: id, memory_store_id })),
				)
				yield* Effect.forEach(
					Arr.chunksOf(mounts, MEMORY_MOUNTS_PER_STATEMENT),
					(batch) =>
						sql`INSERT INTO session_listing_memory ${sql.insert(batch)} ON CONFLICT DO NOTHING`,
					{ discard: true },
				)
				const records = rows.map((row) => ({
					kind: row.kind,
					id: row.id,
					workspace_id: row.workspace_id ?? DEFAULT_WORKSPACE_ID,
					created_at: row.created_at,
					agent_id: row.agent_id,
					status: row.status,
					resource_created_at: row.resource_created_at ?? null,
					resource_name_search: row.resource_name?.search ?? null,
					resource_name_version: row.resource_name?.version ?? null,
					session_agent_version: row.session_agent_version ?? null,
					session_title_search: row.session_title_search ?? null,
					file_name_search: row.file_name_search ?? null,
					file_session_id: row.file_session_id ?? null,
					deployment_id: row.deployment_id ?? null,
					run_trigger: row.run_trigger ?? null,
					run_has_error: row.run_has_error === undefined ? null : Number(row.run_has_error),
					run_status: row.run_status ?? null,
					session_status: row.session_status?.value ?? null,
					session_status_seq: row.session_status?.seq ?? null,
					session_requires_action:
						row.session_status === undefined ? null : Number(row.session_status.requires_action),
				}))
				const firstRecord = records[0]
				if (firstRecord === undefined) {
					return
				}
				// D1 permits up to 100 bound parameters per statement.
				const batchSize = Math.floor(100 / Object.keys(firstRecord).length)
				yield* Effect.forEach(
					Arr.chunksOf(records, batchSize),
					(batch) =>
						sql`INSERT INTO listing ${sql.insert(batch)} ON CONFLICT (kind, id) DO UPDATE SET
						workspace_id = CASE
							WHEN excluded.workspace_id <> 'ws_default' THEN excluded.workspace_id
							ELSE listing.workspace_id
						END,
						created_at = CASE
							WHEN excluded.resource_created_at IS NOT NULL THEN excluded.resource_created_at
							WHEN excluded.session_agent_version IS NOT NULL THEN excluded.created_at
							ELSE listing.created_at
						END,
						status = CASE WHEN excluded.status > listing.status THEN excluded.status ELSE listing.status END,
						agent_id = CASE
							WHEN excluded.kind = 'automation' AND excluded.resource_name_version IS NOT NULL THEN CASE
								WHEN excluded.resource_name_version > COALESCE(listing.resource_name_version, 0) THEN excluded.agent_id
								ELSE listing.agent_id
							END
							ELSE COALESCE(excluded.agent_id, listing.agent_id)
						END,
						resource_created_at = COALESCE(excluded.resource_created_at, listing.resource_created_at),
						resource_name_search = CASE
							WHEN excluded.resource_name_version > COALESCE(listing.resource_name_version, 0)
								THEN excluded.resource_name_search
							ELSE listing.resource_name_search
						END,
						resource_name_version = CASE
							WHEN excluded.resource_name_version > COALESCE(listing.resource_name_version, 0)
								THEN excluded.resource_name_version
							ELSE listing.resource_name_version
						END,
						session_agent_version = COALESCE(excluded.session_agent_version, listing.session_agent_version),
						session_title_search = COALESCE(excluded.session_title_search, listing.session_title_search),
						file_name_search = COALESCE(excluded.file_name_search, listing.file_name_search),
						file_session_id = COALESCE(excluded.file_session_id, listing.file_session_id),
						deployment_id = COALESCE(excluded.deployment_id, listing.deployment_id),
						run_trigger = COALESCE(excluded.run_trigger, listing.run_trigger),
						run_has_error = COALESCE(excluded.run_has_error, listing.run_has_error),
						run_status = CASE
							WHEN excluded.run_status = 'queued' THEN COALESCE(listing.run_status, excluded.run_status)
							WHEN excluded.run_status IN ('waiting', 'running') AND listing.run_status NOT IN ('queued', 'waiting', 'running') THEN listing.run_status
							ELSE COALESCE(excluded.run_status, listing.run_status)
						END,
						session_status = CASE WHEN excluded.session_status_seq > COALESCE(listing.session_status_seq, 0) THEN excluded.session_status ELSE listing.session_status END,
						session_requires_action = CASE
							WHEN excluded.session_status_seq > COALESCE(listing.session_status_seq, 0)
								THEN excluded.session_requires_action
							WHEN excluded.session_status_seq = listing.session_status_seq
								THEN COALESCE(listing.session_requires_action, excluded.session_requires_action)
							ELSE listing.session_requires_action
						END,
						session_status_seq = CASE WHEN excluded.session_status_seq > COALESCE(listing.session_status_seq, 0) THEN excluded.session_status_seq ELSE listing.session_status_seq END`,
					{ discard: true },
				)
			}).pipe(Effect.orDie),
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
		get: (kind, id, workspaceId) =>
			Effect.orDie(
				Effect.map(
					sql<Row>`SELECT id, created_at FROM listing WHERE ${sql.and([
						sql`kind = ${kind}`,
						sql`id = ${id}`,
						sql`status = ${sql.literal(String(LISTED))}`,
						...(workspaceId === undefined ? [] : [sql`workspace_id = ${workspaceId}`]),
					])} LIMIT 1`,
					(rows) => {
						const row = rows[0]
						return row === undefined ? null : entryOf(row)
					},
				),
			),
	})
})

export const SqlListingStore = Layer.effect(ListingStore, makeSqlListingStore)
