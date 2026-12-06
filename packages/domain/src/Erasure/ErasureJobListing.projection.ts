import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import { ResourceListCursor } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { InvalidListingCursor } from "../Listing/InvalidListingCursor.rejection.ts"
import { LIST_PAGE_MAX } from "../Listing/ListResources.query.ts"
import { LISTED, ListingEntry, ListingOrder, ListingStore } from "../Listing/ListingStore.ts"
import type { ListingChange } from "../Listing/ListingStore.ts"
import { WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { ErasureJob, ErasureJobOpened } from "./ErasureJob.aggregate.ts"

export class ErasureJobListing extends Domain.Projection(
	"ErasureJobListing",
	{
		from: [ErasureJob],
		key: Schema.String,
		keyOf: {
			ErasureJob: ({ source }) => source.id,
		},
		on: [ErasureJobOpened],
	},
	{
		description: "Every erasure job in creation order scoped by workspace.",
	},
) {}

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof ErasureJobListing>): ListingChange => {
	const at = DateTime.toEpochMillis(envelope.at)
	return {
		kind: "erasure_job",
		id,
		workspace_id: event.workspace_id,
		created_at: at,
		agent_id: event.target_session_id === "" ? null : event.target_session_id,
		status: LISTED,
		resource_created_at: at,
	}
}

export const ErasureJobListingLive = ErasureJobListing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		return (batch) => store.record(batch.map(changeOf))
	}),
	{ batch: { size: 100 }, version: 1 },
)

export class ListErasureJobs extends Domain.Query(
	"ListErasureJobs",
	{
		input: {
			workspace_id: Schema.optionalKey(WorkspaceId),
			order: ListingOrder,
		},
		success: ListingEntry,
		paged: true,
		waitsFor: [ErasureJobListing],
		rejects: [InvalidListingCursor],
	},
	{
		description: "Erasure jobs for a workspace in creation order.",
	},
) {}

export const ListErasureJobsLive = ListErasureJobs.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		const isCursor = Schema.is(ResourceListCursor)
		return ({ workspace_id, order }, page) =>
			page.after === undefined || isCursor(page.after)
				? store.page(
						{
							kind: "erasure_job",
							...(workspace_id === undefined ? {} : { workspace_id }),
							include_archived: false,
							agent_id: null,
							order,
						},
						page,
					)
				: Effect.fail(new InvalidListingCursor({ cursor: page.after }))
	}),
	{ take: { default: 50, max: LIST_PAGE_MAX } },
)
