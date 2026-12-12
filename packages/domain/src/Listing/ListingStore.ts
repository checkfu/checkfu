import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type {
	AutomationRunStatus,
	AutomationTrigger,
	SessionStatus,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

export const LIST_PAGE_MAX = 100

export interface ListingPageRequest {
	readonly after?: string | undefined
	readonly take: number
}

export interface ListingPage<A> {
	readonly entries: ReadonlyArray<A>
	readonly cursor: string | null
}

export const ListingKind = Schema.Literals([
	"workspace",
	"api_key",
	"agent",
	"environment",
	"session",
	"automation",
	"deployment_run",
	"artifact",
	"vault",
	"vault_credential",
	"webhook",
	"memory_store",
	"file",
	"budget",
	"erasure_job",
	"mcp_event_subscription",
	"mcp_event_firing",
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
	readonly workspace_id?: WorkspaceId
	readonly created_at: number
	readonly agent_id: string | null
	readonly status: ListingStatus
	readonly resource_created_at?: number
	readonly resource_name?: {
		readonly search: string
		readonly version: number
	}
	readonly session_agent_version?: number
	readonly session_title_search?: string
	readonly file_name_search?: string
	readonly file_session_id?: string
	readonly deployment_id?: string
	readonly memory_store_ids?: ReadonlyArray<string>
	readonly vault_ids?: ReadonlyArray<string>
	readonly run_trigger?: AutomationTrigger
	readonly run_has_error?: boolean
	readonly run_status?: AutomationRunStatus
	readonly session_status?: {
		readonly value: SessionStatus
		readonly requires_action: boolean
		readonly seq: number
	}
}

export interface ListingFilter {
	readonly kind: ListingKind
	readonly workspace_id?: WorkspaceId
	readonly include_archived: boolean
	readonly agent_id: string | null
	readonly order: ListingOrder
	readonly created_from?: number
	readonly created_through?: number
	readonly agent_version?: number
	readonly name_contains?: string
	readonly title_contains?: string
	readonly filename_contains?: string
	readonly deployment_id?: string
	readonly memory_store_id?: string
	readonly vault_id?: string
	readonly session_id?: string
	readonly trigger_type?: AutomationTrigger
	readonly has_error?: boolean
	readonly run_status?: AutomationRunStatus
	readonly run_statuses?: readonly [AutomationRunStatus, ...Array<AutomationRunStatus>]
	readonly statuses?: readonly [SessionStatus, ...Array<SessionStatus>]
	readonly requires_action?: boolean
}

// Use the same case and normalization rules in JS, SQLite and Postgres. Postgres text cannot hold NUL.
export const listingSearchKey = (text: string): string =>
	text.trim().toWellFormed().replaceAll("\0", "\uFFFD").normalize().toUpperCase()

export const containsListingTime = (
	time: number,
	{ created_from, created_through }: Pick<ListingFilter, "created_from" | "created_through">,
): boolean =>
	(created_from === undefined || time >= created_from) &&
	(created_through === undefined || time <= created_through)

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

/** Order resource IDs like the binary SQLite and PostgreSQL listing collations. */
export const compareListingIds = (a: string, b: string): number => {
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

export const compareListingPositions = (a: ListingPosition, b: ListingPosition): number =>
	a.created_at - b.created_at || compareListingIds(a.id, b.id)

const isPendingRun = (status: AutomationRunStatus | undefined) =>
	status === "queued" || status === "running" || status === "waiting"

export const mergeListingChange = (row: ListingChange, change: ListingChange): ListingChange => {
	const workspaceId =
		change.workspace_id !== undefined && change.workspace_id !== DEFAULT_WORKSPACE_ID
			? change.workspace_id
			: (row.workspace_id ?? change.workspace_id)
	return {
		...row,
		...change,
		...(workspaceId === undefined ? {} : { workspace_id: workspaceId }),
		created_at:
			change.resource_created_at ??
			(change.session_agent_version === undefined ? row.created_at : change.created_at),
		agent_id:
			change.kind === "automation" && change.resource_name !== undefined
				? change.resource_name.version > (row.resource_name?.version ?? 0)
					? change.agent_id
					: row.agent_id
				: (change.agent_id ?? row.agent_id),
		status: change.status > row.status ? change.status : row.status,
		...(row.run_status !== undefined &&
		isPendingRun(change.run_status) &&
		(change.run_status === "queued" || !isPendingRun(row.run_status))
			? { run_status: row.run_status }
			: {}),
		...(row.resource_name !== undefined &&
		row.resource_name.version >= (change.resource_name?.version ?? 0)
			? { resource_name: row.resource_name }
			: {}),
		...(row.session_status !== undefined &&
		row.session_status.seq > (change.session_status?.seq ?? 0)
			? { session_status: row.session_status }
			: {}),
	}
}

export const mergeListingChanges = (
	changes: ReadonlyArray<ListingChange>,
): ReadonlyArray<ListingChange> => {
	const rows = new Map<string, ListingChange>()
	for (const change of changes) {
		const key = `${change.kind}/${change.id}`
		const row = rows.get(key)
		rows.set(key, row === undefined ? change : mergeListingChange(row, change))
	}
	return [...rows.values()]
}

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
		{ after, take }: ListingPageRequest,
	): Effect.Effect<ListingPage<ListingEntry>> =>
		Effect.sync(() => {
			const cursor = after === undefined ? undefined : parseListingCursor(after)
			const direction = filter.order === "asc" ? 1 : -1
			const matching = [...rows.values()]
				.filter(
					(row) =>
						row.kind === filter.kind &&
						(filter.workspace_id === undefined ||
							(row.workspace_id ?? DEFAULT_WORKSPACE_ID) === filter.workspace_id) &&
						row.status <= (filter.include_archived ? ARCHIVED : LISTED) &&
						(filter.agent_id === null || row.agent_id === filter.agent_id) &&
						(filter.agent_version === undefined ||
							row.session_agent_version === filter.agent_version) &&
						(filter.name_contains === undefined ||
							row.resource_name?.search.includes(filter.name_contains) === true) &&
						(filter.title_contains === undefined ||
							row.session_title_search?.includes(filter.title_contains) === true) &&
						(filter.filename_contains === undefined ||
							row.file_name_search?.includes(filter.filename_contains) === true) &&
						(filter.deployment_id === undefined || row.deployment_id === filter.deployment_id) &&
						(filter.session_id === undefined || row.file_session_id === filter.session_id) &&
						(filter.trigger_type === undefined || row.run_trigger === filter.trigger_type) &&
						(filter.has_error === undefined || (row.run_has_error ?? false) === filter.has_error) &&
						(filter.run_status === undefined || row.run_status === filter.run_status) &&
						(filter.run_statuses === undefined ||
							(row.run_status !== undefined && filter.run_statuses.includes(row.run_status))) &&
						(filter.memory_store_id === undefined ||
							row.memory_store_ids?.includes(filter.memory_store_id) === true) &&
						(filter.vault_id === undefined || row.vault_ids?.includes(filter.vault_id) === true) &&
						(filter.statuses === undefined ||
							(row.session_status !== undefined &&
								filter.statuses.includes(row.session_status.value))) &&
						(filter.requires_action === undefined ||
							row.session_status?.requires_action === filter.requires_action) &&
						containsListingTime(row.created_at, filter) &&
						(cursor === undefined || compareListingPositions(row, cursor) * direction > 0),
				)
				.sort((a, b) => compareListingPositions(a, b) * direction)
			const entries = matching.slice(0, take)
			const last = entries.at(-1)
			return {
				entries: entries.map(({ id, created_at }) => ({ id, created_at })),
				cursor: matching.length > take && last !== undefined ? listingCursor(last) : null,
			}
		})
	const get = (
		kind: ListingKind,
		id: string,
		workspaceId?: WorkspaceId,
	): Effect.Effect<ListingEntry | null> =>
		Effect.sync(() => {
			const row = rows.get(`${kind}/${id}`)
			return row !== undefined &&
				row.status === LISTED &&
				(workspaceId === undefined || (row.workspace_id ?? DEFAULT_WORKSPACE_ID) === workspaceId)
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
			page: ListingPageRequest,
		) => Effect.Effect<ListingPage<ListingEntry>, never, RuntimeContext>
		readonly get: (
			kind: ListingKind,
			id: string,
			workspaceId?: WorkspaceId,
		) => Effect.Effect<ListingEntry | null, never, RuntimeContext>
	}
>()("Checkfu/ListingStore") {
	static readonly memory = Layer.unwrap(Effect.sync(() => makeListingStoreMemory().layer))
}
