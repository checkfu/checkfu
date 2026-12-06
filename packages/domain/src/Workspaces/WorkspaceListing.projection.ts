import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	ARCHIVED,
	DELETED,
	LISTED,
	ListingStore,
	listingSearchKey,
} from "../Listing/ListingStore.ts"
import type { ListingChange } from "../Listing/ListingStore.ts"
import { WorkspaceArchivedEvent } from "./ArchiveWorkspace.command.ts"
import { WorkspaceErased } from "./CompleteWorkspaceErasure.command.ts"
import { WorkspaceCreated } from "./CreateWorkspace.command.ts"
import { WorkspaceRestored } from "./RestoreWorkspace.command.ts"
import { WorkspaceUpdated } from "./UpdateWorkspace.command.ts"
import { Workspace } from "./Workspace.aggregate.ts"

export class WorkspaceListing extends Domain.Projection(
	"WorkspaceListing",
	{
		from: [Workspace],
		key: Schema.String,
		keyOf: {
			Workspace: ({ source }) => source.id,
		},
		on: [
			WorkspaceCreated,
			WorkspaceUpdated,
			WorkspaceArchivedEvent,
			WorkspaceRestored,
			WorkspaceErased,
		],
	},
	{
		description: "Every workspace in creation order with its listing status and name.",
	},
) {}

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof WorkspaceListing>): ListingChange => {
	const at = DateTime.toEpochMillis(envelope.at)
	switch (event._tag) {
		case "workspace.created":
			return {
				kind: "workspace",
				id,
				created_at: at,
				agent_id: null,
				status: LISTED,
				resource_created_at: at,
				resource_name: {
					search: listingSearchKey(event.name),
					version: envelope.seq,
				},
			}
		case "workspace.updated":
			return {
				kind: "workspace",
				id,
				created_at: at,
				agent_id: null,
				status: LISTED,
				resource_name: {
					search: listingSearchKey(event.name),
					version: envelope.seq,
				},
			}
		case "workspace.archived":
			return {
				kind: "workspace",
				id,
				created_at: at,
				agent_id: null,
				status: ARCHIVED,
			}
		case "workspace.restored":
			return {
				kind: "workspace",
				id,
				created_at: at,
				agent_id: null,
				status: LISTED,
			}
		case "workspace.erased":
			return {
				kind: "workspace",
				id,
				created_at: at,
				agent_id: null,
				status: DELETED,
			}
	}
}

export const WORKSPACE_LISTING_VERSION = 1

export const WorkspaceListingLive = WorkspaceListing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		return (batch) => store.record(batch.map(changeOf))
	}),
	{ batch: { size: 100 }, version: WORKSPACE_LISTING_VERSION },
)
