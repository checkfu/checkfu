import * as Model from "@alchemy.run/domain/Model"
import * as Query from "@alchemy.run/domain/Query"
import { ListingEntry, listingCursor, listingSearchKey } from "@checkfu/domain/Listing/ListingStore"
import type { ListingFilter, ListingKind, ListingOrder } from "@checkfu/domain/Listing/ListingStore"
import { ListApiKeys } from "@checkfu/domain/ApiKeys/ListApiKeys.query"
import { ListBudgets } from "@checkfu/domain/Budgets/BudgetListing.projection"
import { ListErasureJobs } from "@checkfu/domain/Erasure/ErasureJobListing.projection"
import { ListResources } from "@checkfu/domain/Listing/ListResources.query"
import { ListCredentials } from "@checkfu/domain/Vault/ListCredentials.query"
import { ListVaults } from "@checkfu/domain/Vault/ListVaults.query"
import { ListWebhooks } from "@checkfu/domain/Webhook/ListWebhooks.query"
import { ListWorkspaces } from "@checkfu/domain/Workspaces/ListWorkspaces.query"
import { ERRORS } from "@checkfu/sdk/Api"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as DateTime from "effect/DateTime"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"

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
	readonly session_id?: ListingFilter["session_id"]
	readonly statuses?: ListingFilter["statuses"]
	readonly requires_action?: boolean
	readonly trigger_type?: ListingFilter["trigger_type"]
	readonly has_error?: ListingFilter["has_error"]
	readonly run_status?: ListingFilter["run_status"]
	readonly run_statuses?: ListingFilter["run_statuses"]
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

export const pageBytesWith = (bytes: number, count: number, size: number): number =>
	(count === 0 ? 2 : bytes + 1) + size

const isNotFound = Schema.is(ERRORS[404])

const decodePage = Schema.decodeUnknownEffect(
	Schema.Struct({ entries: Schema.Array(ListingEntry), cursor: Schema.NullOr(Schema.String) }),
)

const isConsistencyTimeout = (error: unknown): boolean =>
	typeof error === "object" &&
	error !== null &&
	"_tag" in error &&
	error._tag === "ConsistencyTimeout"

export class WebhookListingTimeout extends Data.TaggedError("WebhookListingTimeout")<{
	readonly receipt: Query.AtLeast
}> {}

export class WorkspaceListingTimeout extends Data.TaggedError("WorkspaceListingTimeout")<{
	readonly receipt: Query.AtLeast
}> {}

export interface WorkspaceListingQueryService {
	readonly page: (
		input: {
			readonly order: ListingOrder
			readonly include_archived: boolean
			readonly name_contains?: string
		},
		options?: Query.RunOptions,
	) => Effect.Effect<Query.Page<ListingEntry>, WorkspaceListingTimeout>
	readonly lookup: (id: string) => Effect.Effect<Query.Page<ListingEntry>, WorkspaceListingTimeout>
	readonly waitFor: (receipt: Query.AtLeast) => Effect.Effect<void, WorkspaceListingTimeout>
}

export class WorkspaceListingQuery extends Context.Service<
	WorkspaceListingQuery,
	WorkspaceListingQueryService
>()("@checkfu/api/WorkspaceListingQuery") {}

export const WorkspaceListingQueryLive = Layer.effect(
	WorkspaceListingQuery,
	Effect.gen(function* () {
		const query = (yield* Model.Internals).queries.get(ListWorkspaces.queryName)
		if (query === undefined) {
			return yield* Effect.die(new Error("ListWorkspaces is not hosted by the Workspaces model."))
		}
		const runQuery = (
			input: {
				readonly order: ListingOrder
				readonly include_archived: boolean
				readonly name_contains?: string
				readonly id?: string | null
			},
			options: Query.RunOptions = {},
		): Effect.Effect<Query.Page<ListingEntry>, WorkspaceListingTimeout> =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(Effect.orDie(query.run(input, options)))
				if (Exit.isFailure(exit)) {
					const error = Cause.squash(exit.cause)
					if (isConsistencyTimeout(error) && options.atLeast !== undefined) {
						const [receipt] = Query.receiptsOf(options.atLeast)
						if (receipt !== undefined) {
							return yield* new WorkspaceListingTimeout({ receipt })
						}
					}
					return yield* Effect.failCause(exit.cause)
				}
				return yield* decodePage(exit.value).pipe(Effect.orDie)
			})
		return {
			page: (input, options) => runQuery(input, options),
			lookup: (id) => runQuery({ order: "asc", include_archived: true, id }, { take: 1 }),
			waitFor: (receipt) =>
				Effect.asVoid(
					runQuery({ order: "asc", include_archived: true }, { take: 1, atLeast: receipt }),
				),
		}
	}),
)

export class ApiKeyListingTimeout extends Data.TaggedError("ApiKeyListingTimeout")<{
	readonly receipt: Query.AtLeast
}> {}

export interface ApiKeyListingQueryService {
	readonly page: (
		input: {
			readonly order: ListingOrder
			readonly include_archived: boolean
			readonly workspace_id?: WorkspaceId
		},
		options?: Query.RunOptions,
	) => Effect.Effect<Query.Page<ListingEntry>, ApiKeyListingTimeout>
	readonly waitFor: (receipt: Query.AtLeast) => Effect.Effect<void, ApiKeyListingTimeout>
}

export class ApiKeyListingQuery extends Context.Service<
	ApiKeyListingQuery,
	ApiKeyListingQueryService
>()("@checkfu/api/ApiKeyListingQuery") {}

export const ApiKeyListingQueryLive = Layer.effect(
	ApiKeyListingQuery,
	Effect.gen(function* () {
		const query = (yield* Model.Internals).queries.get(ListApiKeys.queryName)
		if (query === undefined) {
			return yield* Effect.die(new Error("ListApiKeys is not hosted by the ApiKeys model."))
		}
		const runQuery = (
			input: {
				readonly order: ListingOrder
				readonly include_archived: boolean
				readonly workspace_id?: WorkspaceId
			},
			options: Query.RunOptions = {},
		): Effect.Effect<Query.Page<ListingEntry>, ApiKeyListingTimeout> =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(Effect.orDie(query.run(input, options)))
				if (Exit.isFailure(exit)) {
					const error = Cause.squash(exit.cause)
					if (isConsistencyTimeout(error) && options.atLeast !== undefined) {
						const [receipt] = Query.receiptsOf(options.atLeast)
						if (receipt !== undefined) {
							return yield* new ApiKeyListingTimeout({ receipt })
						}
					}
					return yield* Effect.failCause(exit.cause)
				}
				return yield* decodePage(exit.value).pipe(Effect.orDie)
			})
		return {
			page: (input, options) => runQuery(input, options),
			waitFor: (receipt) =>
				Effect.asVoid(
					runQuery({ order: "asc", include_archived: true }, { take: 1, atLeast: receipt }),
				),
		}
	}),
)

export class BudgetListingTimeout extends Data.TaggedError("BudgetListingTimeout")<{
	readonly receipt: Query.AtLeast
}> {}

export interface BudgetListingQueryService {
	readonly page: (
		input: {
			readonly order: ListingOrder
			readonly include_archived: boolean
			readonly workspace_id?: WorkspaceId
		},
		options?: Query.RunOptions,
	) => Effect.Effect<Query.Page<ListingEntry>, BudgetListingTimeout>
	readonly waitFor: (receipt: Query.AtLeast) => Effect.Effect<void, BudgetListingTimeout>
}

export class BudgetListingQuery extends Context.Service<
	BudgetListingQuery,
	BudgetListingQueryService
>()("@checkfu/api/BudgetListingQuery") {}

export const BudgetListingQueryLive = Layer.effect(
	BudgetListingQuery,
	Effect.gen(function* () {
		const query = (yield* Model.Internals).queries.get(ListBudgets.queryName)
		if (query === undefined) {
			return yield* Effect.die(new Error("ListBudgets is not hosted by the Budgets model."))
		}
		const runQuery = (
			input: {
				readonly order: ListingOrder
				readonly include_archived: boolean
				readonly workspace_id?: WorkspaceId
			},
			options: Query.RunOptions = {},
		): Effect.Effect<Query.Page<ListingEntry>, BudgetListingTimeout> =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(Effect.orDie(query.run(input, options)))
				if (Exit.isFailure(exit)) {
					const error = Cause.squash(exit.cause)
					if (isConsistencyTimeout(error) && options.atLeast !== undefined) {
						const [receipt] = Query.receiptsOf(options.atLeast)
						if (receipt !== undefined) {
							return yield* new BudgetListingTimeout({ receipt })
						}
					}
					return yield* Effect.failCause(exit.cause)
				}
				return yield* decodePage(exit.value).pipe(Effect.orDie)
			})
		return {
			page: (input, options) => runQuery(input, options),
			waitFor: (receipt) =>
				Effect.asVoid(
					runQuery({ order: "asc", include_archived: true }, { take: 1, atLeast: receipt }),
				),
		}
	}),
)

export class ErasureJobListingTimeout extends Data.TaggedError("ErasureJobListingTimeout")<{
	readonly receipt: Query.AtLeast
}> {}

export interface ErasureJobListingQueryService {
	readonly page: (
		input: {
			readonly order: ListingOrder
			readonly workspace_id?: WorkspaceId
		},
		options?: Query.RunOptions,
	) => Effect.Effect<Query.Page<ListingEntry>, ErasureJobListingTimeout>
	readonly waitFor: (receipt: Query.AtLeast) => Effect.Effect<void, ErasureJobListingTimeout>
}

export class ErasureJobListingQuery extends Context.Service<
	ErasureJobListingQuery,
	ErasureJobListingQueryService
>()("@checkfu/api/ErasureJobListingQuery") {}

export const ErasureJobListingQueryLive = Layer.effect(
	ErasureJobListingQuery,
	Effect.gen(function* () {
		const query = (yield* Model.Internals).queries.get(ListErasureJobs.queryName)
		if (query === undefined) {
			return yield* Effect.die(new Error("ListErasureJobs is not hosted by the Erasure model."))
		}
		const runQuery = (
			input: {
				readonly order: ListingOrder
				readonly workspace_id?: WorkspaceId
			},
			options: Query.RunOptions = {},
		): Effect.Effect<Query.Page<ListingEntry>, ErasureJobListingTimeout> =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(Effect.orDie(query.run(input, options)))
				if (Exit.isFailure(exit)) {
					const error = Cause.squash(exit.cause)
					if (isConsistencyTimeout(error) && options.atLeast !== undefined) {
						const [receipt] = Query.receiptsOf(options.atLeast)
						if (receipt !== undefined) {
							return yield* new ErasureJobListingTimeout({ receipt })
						}
					}
					return yield* Effect.failCause(exit.cause)
				}
				return yield* decodePage(exit.value).pipe(Effect.orDie)
			})
		return {
			page: (input, options) => runQuery(input, options),
			waitFor: (receipt) =>
				Effect.asVoid(runQuery({ order: "asc" }, { take: 1, atLeast: receipt })),
		}
	}),
)

export interface WebhookListingQueryService {
	readonly page: (
		order: ListingOrder,
		options?: Query.RunOptions,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<Query.Page<ListingEntry>, WebhookListingTimeout>
	readonly lookup: (
		id: string,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<Query.Page<ListingEntry>, WebhookListingTimeout>
	readonly waitFor: (receipt: Query.AtLeast) => Effect.Effect<void, WebhookListingTimeout>
}

export class WebhookListingQuery extends Context.Service<
	WebhookListingQuery,
	WebhookListingQueryService
>()("@checkfu/api/WebhookListingQuery") {}

/**
 * Captures the `Webhooks` model's `ListWebhooks` query host before it is merged
 * alongside the `Checkfu` model (whose own `Model.Internals` would otherwise
 * shadow `Webhooks`'s `Model.Internals`).
 */
export const WebhookListingQueryLive = Layer.effect(
	WebhookListingQuery,
	Effect.gen(function* () {
		const query = (yield* Model.Internals).queries.get(ListWebhooks.queryName)
		if (query === undefined) {
			return yield* Effect.die(new Error("ListWebhooks is not hosted by the Webhooks model."))
		}
		const runQuery = (
			input: {
				readonly order: ListingOrder
				readonly id?: string | null
				readonly workspace_id?: WorkspaceId
			},
			options: Query.RunOptions = {},
		): Effect.Effect<Query.Page<ListingEntry>, WebhookListingTimeout> =>
			Effect.gen(function* () {
				const exit = yield* Effect.exit(Effect.orDie(query.run(input, options)))
				if (Exit.isFailure(exit)) {
					const error = Cause.squash(exit.cause)
					if (isConsistencyTimeout(error) && options.atLeast !== undefined) {
						const [receipt] = Query.receiptsOf(options.atLeast)
						if (receipt !== undefined) {
							return yield* new WebhookListingTimeout({ receipt })
						}
					}
					return yield* Effect.failCause(exit.cause)
				}
				return yield* decodePage(exit.value).pipe(Effect.orDie)
			})
		return {
			page: (order, options, workspaceId) =>
				runQuery(
					workspaceId === undefined ? { order } : { order, workspace_id: workspaceId },
					options,
				),
			lookup: (id, workspaceId) =>
				runQuery(
					workspaceId === undefined
						? { order: "asc", id }
						: { order: "asc", id, workspace_id: workspaceId },
					{ take: 1 },
				),
			waitFor: (receipt) =>
				Effect.asVoid(runQuery({ order: "asc" }, { take: 1, atLeast: receipt })),
		}
	}),
)

type PageOf<RP> = (
	filter: ListingFilter,
	page: Query.PageRequest,
) => Effect.Effect<
	{ readonly entries: ReadonlyArray<ListingEntry>; readonly cursor: string | null },
	never,
	RP
>

type OwnedBy = (resource: unknown, parent: string) => boolean

const ownedByAgent: OwnedBy = (resource, parent) =>
	Predicate.hasProperty(resource, "agent") &&
	Predicate.hasProperty(resource.agent, "id") &&
	resource.agent?.id === parent

const ownedByVault: OwnedBy = (resource, parent) =>
	Predicate.hasProperty(resource, "vault_id") && resource.vault_id === parent

export const hydratePage = <Entry, A extends object, E, R>(
	entries: ReadonlyArray<Entry>,
	retrieve: (entry: Entry) => Effect.Effect<A | null, E, R>,
	maxBytes = LIST_PAGE_BYTES,
) =>
	Effect.gen(function* () {
		const data: Array<A> = []
		let bytes = 0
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
						const next = pageBytesWith(bytes, data.length, size)
						if (data.length > 0 && next > maxBytes) {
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
		return { data, lastHandled, firstOmitted }
	})

const scanListingPage = <A extends object, E, R>(
	page: Query.Page<ListingEntry>,
	input: Pick<ListQuery, "include_archived" | "agent_id" | "name_contains">,
	retrieve: (id: string) => Effect.Effect<A, E, R>,
	ownedBy: OwnedBy = ownedByAgent,
	include?: (resource: A) => boolean,
) =>
	Effect.gen(function* () {
		const includeArchived = input.include_archived ?? false
		const { data, lastHandled, firstOmitted } = yield* hydratePage(page.entries, (entry) =>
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
		)
		const cursor =
			firstOmitted !== undefined && lastHandled !== undefined
				? listingCursor(lastHandled)
				: page.cursor
		return {
			page: listPage(data, cursor),
			lastScanned: lastHandled === undefined ? undefined : listingCursor(lastHandled),
		}
	})

export const hydrateListingPage = <A extends object, E, R>(
	page: Query.Page<ListingEntry>,
	input: Pick<ListQuery, "include_archived" | "agent_id">,
	retrieve: (id: string) => Effect.Effect<A, E, R>,
) => Effect.map(scanListingPage(page, input, retrieve), ({ page }) => page)

const listWith = <RP>(pageOf: PageOf<RP>, ownedBy: OwnedBy = ownedByAgent) => {
	const scan = <A extends object, E, R>(
		kind: ListingKind,
		input: ListQuery,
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
	const query = (yield* Model.Internals).queries.get(ListResources.queryName)
	if (query === undefined) {
		return yield* Effect.die(new Error("ListResources is not hosted by the model."))
	}
	return listWith((filter, { take, after }) =>
		Effect.orDie(query.run(filter, { take, ...(after === undefined ? {} : { after }) })).pipe(
			Effect.flatMap(decodePage),
			Effect.orDie,
		),
	)
})

export class VaultListingQueries extends Context.Service<
	VaultListingQueries,
	{ readonly vaults: Query.Host; readonly credentials: Query.Host }
>()("@checkfu/api/VaultListingQueries") {}

export const vaultListingQueriesFrom = <E, R>(vaults: Layer.Layer<Model.Internals, E, R>) =>
	Layer.effect(
		VaultListingQueries,
		Effect.flatMap(Model.Internals, (internals) => {
			const listVaults = internals.queries.get(ListVaults.queryName)
			const listCredentials = internals.queries.get(ListCredentials.queryName)
			return listVaults === undefined || listCredentials === undefined
				? Effect.die(new Error("The Vaults model does not host its listing queries."))
				: Effect.succeed({ vaults: listVaults, credentials: listCredentials })
		}),
	).pipe(Layer.provide(vaults))

const paged = ({ take, after }: Query.PageRequest) => ({
	take,
	...(after === undefined ? {} : { after }),
})

export const makeVaultListers = Effect.gen(function* () {
	const queries = yield* VaultListingQueries
	return {
		vaults: listWith(({ include_archived, order, workspace_id }, page) =>
			Effect.orDie(
				queries.vaults.run(
					{
						include_archived,
						order,
						...(workspace_id === undefined ? {} : { workspace_id }),
					},
					paged(page),
				),
			).pipe(Effect.flatMap(decodePage), Effect.orDie),
		),
		credentials: listWith(
			({ include_archived, order, agent_id, workspace_id }, page) =>
				Effect.orDie(
					queries.credentials.run(
						{
							vault_id: agent_id,
							include_archived,
							order,
							...(workspace_id === undefined ? {} : { workspace_id }),
						},
						paged(page),
					),
				).pipe(Effect.flatMap(decodePage), Effect.orDie),
			ownedByVault,
		),
	}
})
