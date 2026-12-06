import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import { ResourceListCursor } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { InvalidListingCursor } from "../Listing/InvalidListingCursor.rejection.ts"
import { LIST_PAGE_MAX } from "../Listing/ListResources.query.ts"
import {
	ARCHIVED,
	LISTED,
	ListingEntry,
	ListingOrder,
	ListingStore,
	listingSearchKey,
} from "../Listing/ListingStore.ts"
import type { ListingChange } from "../Listing/ListingStore.ts"
import { WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import {
	BudgetArchivedEvent,
	BudgetCreated,
	BudgetUpdated,
	WorkspaceBudget,
} from "./WorkspaceBudget.aggregate.ts"

export class BudgetListing extends Domain.Projection(
	"BudgetListing",
	{
		from: [WorkspaceBudget],
		key: Schema.String,
		keyOf: {
			WorkspaceBudget: ({ source }) => source.id,
		},
		on: [BudgetCreated, BudgetUpdated, BudgetArchivedEvent],
	},
	{
		description: "Every workspace budget in creation order with its status and name.",
	},
) {}

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof BudgetListing>): ListingChange => {
	const at = DateTime.toEpochMillis(envelope.at)
	switch (event._tag) {
		case "budget.created":
			return {
				kind: "budget",
				id,
				workspace_id: event.workspace_id,
				created_at: at,
				agent_id: event.scope_resource_id === "" ? null : event.scope_resource_id,
				status: LISTED,
				resource_created_at: at,
				resource_name: { search: listingSearchKey(event.name), version: envelope.seq },
			}
		case "budget.updated":
			return {
				kind: "budget",
				id,
				created_at: at,
				agent_id: null,
				status: LISTED,
				resource_name: { search: listingSearchKey(event.name), version: envelope.seq },
			}
		case "budget.archived":
			return { kind: "budget", id, created_at: at, agent_id: null, status: ARCHIVED }
	}
}

export const BudgetListingLive = BudgetListing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		return (batch) => store.record(batch.map(changeOf))
	}),
	{ batch: { size: 100 }, version: 1 },
)

export class ListBudgets extends Domain.Query(
	"ListBudgets",
	{
		input: {
			workspace_id: Schema.optionalKey(WorkspaceId),
			order: ListingOrder,
			include_archived: Schema.Boolean,
		},
		success: ListingEntry,
		paged: true,
		waitsFor: [BudgetListing],
		rejects: [InvalidListingCursor],
	},
	{
		description: "Workspace budgets in creation order, a page at a time.",
	},
) {}

export const ListBudgetsLive = ListBudgets.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		const isCursor = Schema.is(ResourceListCursor)
		return ({ workspace_id, order, include_archived }, page) =>
			page.after === undefined || isCursor(page.after)
				? store.page(
						{
							kind: "budget",
							...(workspace_id === undefined ? {} : { workspace_id }),
							include_archived,
							agent_id: null,
							order,
						},
						page,
					)
				: Effect.fail(new InvalidListingCursor({ cursor: page.after }))
	}),
	{ take: { default: 50, max: LIST_PAGE_MAX } },
)
