import * as Domain from "@alchemy.run/domain"
import { ResourceListCursor } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { InvalidListingCursor } from "../Listing/InvalidListingCursor.rejection.ts"
import { LIST_PAGE_MAX } from "../Listing/ListResources.query.ts"
import { ListingEntry, ListingOrder, ListingStore } from "../Listing/ListingStore.ts"
import { WorkspaceListing } from "./WorkspaceListing.projection.ts"

export class ListWorkspaces extends Domain.Query(
	"ListWorkspaces",
	{
		input: {
			order: ListingOrder,
			include_archived: Schema.Boolean,
			name_contains: Schema.optionalKey(Schema.String),
			id: Schema.optionalKey(Schema.NullOr(Schema.String)),
		},
		success: ListingEntry,
		paged: true,
		waitsFor: [WorkspaceListing],
		rejects: [InvalidListingCursor],
	},
	{
		description: "Workspaces in creation order, a page at a time.",
	},
) {}

export const ListWorkspacesLive = ListWorkspaces.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		const isCursor = Schema.is(ResourceListCursor)
		return ({ order, include_archived, name_contains, id }, page) => {
			if (id !== undefined && id !== null) {
				return Effect.map(store.get("workspace", id), (entry) => ({
					entries: entry === null ? [] : [entry],
					cursor: null,
				}))
			}
			return page.after === undefined || isCursor(page.after)
				? store.page(
						{
							kind: "workspace",
							include_archived,
							agent_id: null,
							order,
							...(name_contains === undefined ? {} : { name_contains }),
						},
						page,
					)
				: Effect.fail(new InvalidListingCursor({ cursor: page.after }))
		}
	}),
	{ take: { default: 50, max: LIST_PAGE_MAX } },
)
