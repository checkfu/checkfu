import type * as Query from "@alchemy.run/domain/Query"
import type { AutomationId, MemoryStoreId } from "@checkfu/sdk/Schemas"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

export const ListingKind = Schema.Literals([
	"agent",
	"environment",
	"session",
	"automation",
	"artifact",
	"vault",
	"vault_credential",
	"webhook",
	"memory_store",
	"file",
])
export type ListingKind = typeof ListingKind.Type

export const ListingOrder = Schema.Literals(["asc", "desc"])
export type ListingOrder = typeof ListingOrder.Type

export const LISTED = 0
export const ARCHIVED = 1
export const DELETED = 2
export type ListingStatus = typeof LISTED | typeof ARCHIVED | typeof DELETED

export interface ListingChange {
	readonly kind: ListingKind
	readonly id: string
	readonly created_at: number
	readonly agent_id: string | null
	readonly status: ListingStatus
	readonly session_agent_version?: number
	readonly session_automation_id?: string
	readonly session_memory_store_ids?: ReadonlyArray<string>
}

export interface ListingFilter {
	readonly kind: ListingKind
	readonly include_archived: boolean
	readonly agent_id: string | null
	readonly order: ListingOrder
	readonly created_from?: number
	readonly created_through?: number
	readonly agent_version?: number
	readonly automation_id?: AutomationId
	readonly memory_store_id?: MemoryStoreId
}

export const ListingEntry = Schema.Struct({ id: Schema.String, created_at: Schema.Int })
export type ListingEntry = typeof ListingEntry.Type

export interface ListingPosition {
	readonly created_at: number
	readonly id: string
}

export const listingCursor = (row: ListingPosition): string => `${row.created_at}:${row.id}`

export const parseListingCursor = (cursor: string): ListingPosition => {
	const split = cursor.indexOf(":")
	return { created_at: Number(cursor.slice(0, split)), id: cursor.slice(split + 1) }
}

const compareIds = (a: string, b: string): number => {
	let left = 0
	let right = 0
	while (left < a.length && right < b.length) {
		const x = a.codePointAt(left) ?? 0
		const y = b.codePointAt(right) ?? 0
		if (x !== y) {
			return x - y
		}
		left += x > 0xff_ff ? 2 : 1
		right += y > 0xff_ff ? 2 : 1
	}
	return Number(left < a.length) - Number(right < b.length)
}

const compareRows = (a: ListingPosition, b: ListingPosition): number =>
	a.created_at - b.created_at || compareIds(a.id, b.id)

export const mergeListingChange = (row: ListingChange, change: ListingChange): ListingChange => ({
	...row,
	...change,
	created_at: row.created_at,
	agent_id: change.agent_id ?? row.agent_id,
	status: change.status > row.status ? change.status : row.status,
})

export const makeListingStoreMemory = () => {
	const rows = new Map<string, ListingChange>()
	const record = (changes: ReadonlyArray<ListingChange>): Effect.Effect<void> =>
		Effect.sync(() => {
			for (const change of changes) {
				const key = `${change.kind}/${change.id}`
				const row = rows.get(key)
				rows.set(key, row === undefined ? change : mergeListingChange(row, change))
			}
		})
	const page = (
		filter: ListingFilter,
		{ after, take }: Query.PageRequest,
	): Effect.Effect<Query.Page<ListingEntry>> =>
		Effect.sync(() => {
			const cursor = after === undefined ? undefined : parseListingCursor(after)
			const direction = filter.order === "asc" ? 1 : -1
			const matching = [...rows.values()]
				.filter(
					(row) =>
						row.kind === filter.kind &&
						row.status <= (filter.include_archived ? ARCHIVED : LISTED) &&
						(filter.agent_id === null || row.agent_id === filter.agent_id) &&
						(filter.created_from === undefined || row.created_at >= filter.created_from) &&
						(filter.created_through === undefined || row.created_at <= filter.created_through) &&
						(filter.agent_version === undefined ||
							row.session_agent_version === filter.agent_version) &&
						(filter.automation_id === undefined ||
							row.session_automation_id === filter.automation_id) &&
						(filter.memory_store_id === undefined ||
							row.session_memory_store_ids?.includes(filter.memory_store_id) === true) &&
						(cursor === undefined || compareRows(row, cursor) * direction > 0),
				)
				.sort((a, b) => compareRows(a, b) * direction)
			const entries = matching.slice(0, take)
			const last = entries.at(-1)
			return {
				entries: entries.map(({ id, created_at }) => ({ id, created_at })),
				cursor: matching.length > take && last !== undefined ? listingCursor(last) : null,
			}
		})
	const get = (kind: ListingKind, id: string): Effect.Effect<ListingEntry | null> =>
		Effect.sync(() => {
			const row = rows.get(`${kind}/${id}`)
			return row !== undefined && row.status === LISTED
				? { id: row.id, created_at: row.created_at }
				: null
		})
	return {
		record,
		page,
		get,
		layer: Layer.succeed(ListingStore, ListingStore.of({ record, page, get })),
	}
}

/** @effect-expect-leaking RuntimeContext */
export class ListingStore extends Context.Service<
	ListingStore,
	{
		readonly record: (
			changes: ReadonlyArray<ListingChange>,
		) => Effect.Effect<void, never, RuntimeContext>
		readonly page: (
			filter: ListingFilter,
			page: Query.PageRequest,
		) => Effect.Effect<Query.Page<ListingEntry>, never, RuntimeContext>
		readonly get: (
			kind: ListingKind,
			id: string,
		) => Effect.Effect<ListingEntry | null, never, RuntimeContext>
	}
>()("Checkfu/ListingStore") {
	static readonly memory = Layer.unwrap(Effect.sync(() => makeListingStoreMemory().layer))
}
