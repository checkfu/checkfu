import * as Domain from "@alchemy.run/domain"
import { ResourceListCursor } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { InvalidListingCursor } from "../Listing/InvalidListingCursor.rejection.ts"
import { LIST_PAGE_MAX } from "../Listing/ListResources.query.ts"
import { ListingEntry, ListingOrder, ListingStore } from "../Listing/ListingStore.ts"
import { ApiKeyListing } from "./ApiKeyListing.projection.ts"

export class ListApiKeys extends Domain.Query(
	"ListApiKeys",
	{
		input: {
			order: ListingOrder,
			include_archived: Schema.Boolean,
			workspace_id: Schema.optionalKey(Schema.String),
		},
		success: ListingEntry,
		paged: true,
		waitsFor: [ApiKeyListing],
		rejects: [InvalidListingCursor],
	},
	{
		description: "Named API keys in creation order, a page at a time.",
	},
) {}

export const ListApiKeysLive = ListApiKeys.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		const isCursor = Schema.is(ResourceListCursor)
		return ({ order, include_archived, workspace_id }, page) =>
			page.after === undefined || isCursor(page.after)
				? store.page(
						{
							kind: "api_key",
							include_archived,
							agent_id: workspace_id ?? null,
							order,
						},
						page,
					)
				: Effect.fail(new InvalidListingCursor({ cursor: page.after }))
	}),
	{ take: { default: 50, max: LIST_PAGE_MAX } },
)
