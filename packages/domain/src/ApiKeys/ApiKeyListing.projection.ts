import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ARCHIVED, LISTED, ListingStore, listingSearchKey } from "../Listing/ListingStore.ts"
import type { ListingChange } from "../Listing/ListingStore.ts"
import { ApiKey } from "./ApiKey.aggregate.ts"
import { ApiKeyArchived } from "./ArchiveApiKey.command.ts"
import { ApiKeyCreated } from "./CreateApiKey.command.ts"

export class ApiKeyListing extends Domain.Projection(
	"ApiKeyListing",
	{
		from: [ApiKey],
		key: Schema.String,
		keyOf: {
			ApiKey: ({ source }) => source.id,
		},
		on: [ApiKeyCreated, ApiKeyArchived],
	},
	{
		description: "Every named API key in creation order with its listing status and name.",
	},
) {}

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof ApiKeyListing>): ListingChange => {
	const at = DateTime.toEpochMillis(envelope.at)
	switch (event._tag) {
		case "api_key.created":
			return {
				kind: "api_key",
				id,
				created_at: at,
				agent_id: event.workspace_id === "" ? null : event.workspace_id,
				status: LISTED,
				resource_created_at: at,
				resource_name: { search: listingSearchKey(event.name), version: envelope.seq },
			}
		case "api_key.archived":
			return { kind: "api_key", id, created_at: at, agent_id: null, status: ARCHIVED }
	}
}

export const ApiKeyListingLive = ApiKeyListing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		return (batch) => store.record(batch.map(changeOf))
	}),
	{ batch: { size: 100 }, version: 1 },
)
