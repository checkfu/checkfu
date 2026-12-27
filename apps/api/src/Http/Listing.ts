import { listingCursor, listingSearchKey, parseListingCursor } from "@checkfu/domain/Listing"
import type {
	ListingEntry,
	ListingFilter,
	ListingKind,
	ListingOrder,
} from "@checkfu/domain/Listing"
import { ERRORS } from "@checkfu/sdk/Api"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as DateTime from "effect/DateTime"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantListingFilter } from "../Tenant/TenantStore.ts"

export interface ListQuery {
	readonly workspace_id?: WorkspaceId
	readonly page?: string
	readonly limit?: number
	readonly order?: ListingOrder
	readonly include_archived?: boolean
	readonly agent_id?: string
	readonly created_from?: number
	readonly created_through?: number
	readonly agent_version?: ListingFilter["agent_version"]
	readonly name_contains?: string
	readonly title_contains?: string
	readonly filename_contains?: string
	readonly deployment_id?: ListingFilter["deployment_id"]
	readonly memory_store_id?: ListingFilter["memory_store_id"]
	readonly vault_id?: ListingFilter["vault_id"]
	readonly session_id?: ListingFilter["session_id"]
	readonly statuses?: ListingFilter["statuses"]
	readonly requires_action?: boolean
	readonly trigger_type?: ListingFilter["trigger_type"]
	readonly has_error?: ListingFilter["has_error"]
	readonly run_status?: ListingFilter["run_status"]
	readonly run_statuses?: ListingFilter["run_statuses"]
}

/** `limit` is how many rows to read, `most` how many of them to return once a filter has looked at each. */
interface ScanQuery extends ListQuery {
	readonly most?: number
	readonly priorBytes?: number
}

export const byResourceName = (query: ListQuery & { readonly name?: string }): ListQuery => {
	const name = listingSearchKey(query.name ?? "")
	return name === "" ? query : { ...query, name_contains: name }
}

export const creationTimeRange = (query: {
	readonly "created_at[gt]"?: DateTime.Utc
	readonly "created_at[gte]"?: DateTime.Utc
	readonly "created_at[lt]"?: DateTime.Utc
	readonly "created_at[lte]"?: DateTime.Utc
}) => {
	const gt = query["created_at[gt]"]
	const gte = query["created_at[gte]"]
	const lt = query["created_at[lt]"]
	const lte = query["created_at[lte]"]
	const from = Math.max(
		gt === undefined ? -Infinity : DateTime.toEpochMillis(gt) + 1,
		gte === undefined ? -Infinity : DateTime.toEpochMillis(gte),
	)
	const through = Math.min(
		lt === undefined ? Infinity : DateTime.toEpochMillis(lt) - 1,
		lte === undefined ? Infinity : DateTime.toEpochMillis(lte),
	)
	return {
		...(from === -Infinity ? {} : { created_from: from }),
		...(through === Infinity ? {} : { created_through: through }),
	}
}

export const listPage = <Item>(data: ReadonlyArray<Item>, cursor: string | number | null) => ({
	data,
	next_page: cursor === null ? null : String(cursor),
})

export const LIST_PAGE_BYTES = 4_000_000

const HYDRATE_CONCURRENCY = 10

const utf8 = new TextEncoder()

export const pageBytesWith = (bytes: number, size: number): number =>
	(bytes === 0 ? 2 : bytes + 1) + size

const isNotFound = Schema.is(ERRORS[404])

interface PageRequest {
	readonly take: number
	readonly after?: string | undefined
}

interface PageResult<T> {
	readonly entries: ReadonlyArray<T>
	readonly cursor: string | null
}

type PageOf<RP> = (
	filter: ListingFilter,
	page: PageRequest,
) => Effect.Effect<PageResult<ListingEntry>, never, RP>

type OwnedBy = (resource: unknown, parent: string) => boolean

const ownedByAgent: OwnedBy = (resource, parent) =>
	Predicate.hasProperty(resource, "agent") &&
	Predicate.hasProperty(resource.agent, "id") &&
	resource.agent?.id === parent

export const hydratePage = <Entry, A extends object, E, R>(
	entries: ReadonlyArray<Entry>,
	retrieve: (entry: Entry) => Effect.Effect<A | null, E, R>,
	maxBytes = LIST_PAGE_BYTES,
	most = Number.POSITIVE_INFINITY,
	priorBytes = 0,
) =>
	Effect.gen(function* () {
		const data: Array<A> = []
		let bytes = priorBytes
		let lastHandled: Entry | undefined
		let firstOmitted: Entry | undefined
		yield* Stream.fromIterable(entries).pipe(
			Stream.mapEffect(
				(entry) => Effect.map(Effect.exit(retrieve(entry)), (outcome) => ({ entry, outcome })),
				{ concurrency: HYDRATE_CONCURRENCY },
			),
			Stream.runForEachWhile(({ entry, outcome }) =>
				Effect.gen(function* () {
					const resource = yield* outcome
					if (resource !== null) {
						const size = utf8.encode(JSON.stringify(resource)).length
						const next = pageBytesWith(bytes, size)
						if (bytes > 0 && (next > maxBytes || data.length >= most)) {
							firstOmitted = entry
							return false
						}
						bytes = next
						data.push(resource)
					}
					lastHandled = entry
					return true
				}),
			),
		)
		return { data, lastHandled, firstOmitted, bytes }
	})

/** A page of saved resources whose names match, ended before it passes the byte limit. */
export const readNamedPage = <Row, A extends object, E, R>(
	workspaceId: string,
	query: ListQuery & { readonly name?: string },
	read: (options: {
		readonly workspace_id: string
		readonly include_archived: boolean
		readonly name_contains?: string
		readonly order: "asc" | "desc"
		readonly cursor?: string
		readonly limit: number
	}) => Effect.Effect<{ readonly data: ReadonlyArray<Row>; readonly next_cursor: string | null }>,
	render: (row: Row) => Effect.Effect<A, E, R>,
) =>
	Effect.gen(function* () {
		const name = query.name?.trim() ?? ""
		const options = {
			workspace_id: workspaceId,
			include_archived: query.include_archived ?? false,
			...(name === "" ? {} : { name_contains: name }),
			order: query.order ?? ("desc" as const),
			...(query.page === undefined ? {} : { cursor: query.page }),
			limit: query.limit ?? 50,
		}
		const page = yield* read(options)
		const rendered = yield* Effect.forEach(page.data, render)
		const { data, firstOmitted } = yield* hydratePage(rendered, Effect.succeed)
		if (firstOmitted === undefined) {
			return listPage(data, page.next_cursor)
		}
		// Read again, so that the cursor names the last row of the shorter page.
		const shorter = yield* read({ ...options, limit: data.length })
		return listPage(yield* Effect.forEach(shorter.data, render), shorter.next_cursor)
	})

const scanListingPage = <A extends object, E, R>(
	page: PageResult<ListingEntry>,
	input: Pick<
		ScanQuery,
		"include_archived" | "agent_id" | "name_contains" | "most" | "priorBytes" | "page"
	>,
	retrieve: (id: string) => Effect.Effect<A, E, R>,
	ownedBy: OwnedBy = ownedByAgent,
	include?: (resource: A) => boolean,
) =>
	Effect.gen(function* () {
		const includeArchived = input.include_archived ?? false
		const { data, lastHandled, firstOmitted, bytes } = yield* hydratePage(
			page.entries,
			(entry) =>
				retrieve(entry.id).pipe(
					Effect.catchIf(isNotFound, () => Effect.succeed(null)),
					Effect.map((resource) => {
						if (
							resource === null ||
							(!includeArchived && "archived_at" in resource && resource.archived_at !== null) ||
							(input.agent_id !== undefined && !ownedBy(resource, input.agent_id)) ||
							(input.name_contains !== undefined &&
								(!Predicate.hasProperty(resource, "name") ||
									typeof resource.name !== "string" ||
									!listingSearchKey(resource.name).includes(input.name_contains))) ||
							include?.(resource) === false
						) {
							return null
						}
						return resource
					}),
				),
			LIST_PAGE_BYTES,
			input.most,
			input.priorBytes,
		)
		const cursor =
			firstOmitted === undefined
				? page.cursor
				: lastHandled === undefined
					? (input.page ?? null)
					: listingCursor(lastHandled)
		return {
			page: listPage(data, cursor),
			bytes,
			full: firstOmitted !== undefined,
			lastScanned: lastHandled === undefined ? undefined : listingCursor(lastHandled),
		}
	})

const listWith = <RP>(pageOf: PageOf<RP>, ownedBy: OwnedBy = ownedByAgent) => {
	const scan = <A extends object, E, R>(
		kind: ListingKind,
		input: ScanQuery,
		retrieve: (id: string) => Effect.Effect<A, E, R>,
		include?: (resource: A) => boolean,
	) =>
		Effect.gen(function* () {
			const include_archived = input.include_archived ?? false
			const page = yield* pageOf(
				{
					kind,
					include_archived,
					agent_id: input.agent_id ?? null,
					...(input.workspace_id === undefined ? {} : { workspace_id: input.workspace_id }),
					order: input.order ?? "desc",
					...(input.agent_version === undefined ? {} : { agent_version: input.agent_version }),
					...(input.name_contains === undefined ? {} : { name_contains: input.name_contains }),
					...(input.title_contains === undefined ? {} : { title_contains: input.title_contains }),
					...(input.filename_contains === undefined
						? {}
						: { filename_contains: input.filename_contains }),
					...(input.deployment_id === undefined ? {} : { deployment_id: input.deployment_id }),
					...(input.memory_store_id === undefined
						? {}
						: { memory_store_id: input.memory_store_id }),
					...(input.vault_id === undefined ? {} : { vault_id: input.vault_id }),
					...(input.session_id === undefined ? {} : { session_id: input.session_id }),
					...(input.statuses === undefined ? {} : { statuses: input.statuses }),
					...(input.requires_action === undefined
						? {}
						: { requires_action: input.requires_action }),
					...(input.trigger_type === undefined ? {} : { trigger_type: input.trigger_type }),
					...(input.has_error === undefined ? {} : { has_error: input.has_error }),
					...(input.run_status === undefined ? {} : { run_status: input.run_status }),
					...(input.run_statuses === undefined ? {} : { run_statuses: input.run_statuses }),
					...(input.created_from === undefined ? {} : { created_from: input.created_from }),
					...(input.created_through === undefined
						? {}
						: { created_through: input.created_through }),
				},
				{ take: input.limit ?? 50, after: input.page },
			)
			return yield* scanListingPage(page, input, retrieve, ownedBy, include)
		})
	const list = <A extends object, E, R>(
		kind: ListingKind,
		input: ListQuery,
		retrieve: (id: string) => Effect.Effect<A, E, R>,
	) => Effect.map(scan(kind, input, retrieve), ({ page }) => page)
	return Object.assign(list, { scan })
}

export const makeLister = Effect.gen(function* () {
	const tenants = yield* TenantClient
	return listWith((filter, { take, after }) => {
		const workspaceId = filter.workspace_id ?? DEFAULT_WORKSPACE_ID
		const tenantFilter: TenantListingFilter = {
			kind: filter.kind,
			workspace_id: workspaceId,
			include_archived: filter.include_archived,
			agent_id: filter.agent_id,
			order: filter.order,
			...(filter.agent_version === undefined ? {} : { agent_version: filter.agent_version }),
			...(filter.name_contains === undefined ? {} : { name_contains: filter.name_contains }),
			...(filter.title_contains === undefined ? {} : { title_contains: filter.title_contains }),
			...(filter.filename_contains === undefined
				? {}
				: { filename_contains: filter.filename_contains }),
			...(filter.deployment_id === undefined ? {} : { deployment_id: filter.deployment_id }),
			...(filter.memory_store_id === undefined ? {} : { memory_store_id: filter.memory_store_id }),
			...(filter.vault_id === undefined ? {} : { vault_id: filter.vault_id }),
			...(filter.session_id === undefined ? {} : { session_id: filter.session_id }),
			...(filter.statuses === undefined ? {} : { statuses: filter.statuses }),
			...(filter.requires_action === undefined ? {} : { requires_action: filter.requires_action }),
			...(filter.trigger_type === undefined ? {} : { trigger_type: filter.trigger_type }),
			...(filter.has_error === undefined ? {} : { has_error: filter.has_error }),
			...(filter.run_status === undefined ? {} : { run_status: filter.run_status }),
			...(filter.run_statuses === undefined ? {} : { run_statuses: filter.run_statuses }),
			...(filter.created_from === undefined ? {} : { created_from: filter.created_from }),
			...(filter.created_through === undefined ? {} : { created_through: filter.created_through }),
		}
		const afterEntry = after === undefined ? undefined : parseListingCursor(after)
		return Effect.map(
			tenants.forTenant(workspaceId).pageListingRows(tenantFilter, afterEntry, take + 1),
			(rows): PageResult<ListingEntry> => {
				const hasMore = rows.length > take
				const page = hasMore ? rows.slice(0, take) : rows
				const last = page.at(-1)
				return {
					entries: page.map((entry) => ({
						id: entry.id,
						created_at: entry.created_at,
					})),
					cursor: hasMore && last !== undefined ? listingCursor(last) : null,
				}
			},
		)
	})
})
