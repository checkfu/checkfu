import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	AutomationRunStatus,
	AutomationTrigger,
	PositiveInt,
	ResourceListCursor,
	SessionStatus,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import { InvalidListingCursor } from "./InvalidListingCursor.rejection.ts"
import { Listing } from "./Listing.projection.ts"
import { ListingEntry, ListingKind, ListingOrder, ListingStore } from "./ListingStore.ts"

export const LIST_PAGE_MAX = 100
const MAX_INDEX_PAGE_SIZE = 1000

export class ListResources extends Domain.Query(
	"ListResources",
	{
		input: {
			kind: ListingKind,
			workspace_id: Schema.optionalKey(WorkspaceId),
			include_archived: Schema.Boolean,
			agent_id: Schema.NullOr(Schema.String),
			order: ListingOrder,
			created_from: Schema.optionalKey(Schema.Int),
			created_through: Schema.optionalKey(Schema.Int),
			agent_version: Schema.optionalKey(PositiveInt),
			name_contains: Schema.optionalKey(Schema.String),
			title_contains: Schema.optionalKey(Schema.String),
			filename_contains: Schema.optionalKey(Schema.String),
			deployment_id: Schema.optionalKey(Schema.String),
			memory_store_id: Schema.optionalKey(Schema.String),
			session_id: Schema.optionalKey(Schema.String),
			trigger_type: Schema.optionalKey(AutomationTrigger),
			has_error: Schema.optionalKey(Schema.Boolean),
			run_status: Schema.optionalKey(AutomationRunStatus),
			statuses: Schema.optionalKey(
				Schema.NonEmptyArray(SessionStatus).check(Schema.isMaxLength(12)),
			),
			requires_action: Schema.optionalKey(Schema.Boolean),
		},
		success: ListingEntry,
		paged: true,
		waitsFor: [Listing],
		rejects: [InvalidListingCursor],
	},
	{
		description:
			"Agents, environments, sessions, automations or artifacts in creation order, a page at a time, leaving out archived ones unless asked.",
	},
) {}

export const ListResourcesLive = ListResources.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		const isCursor = Schema.is(ResourceListCursor)
		return (input, page) =>
			page.after === undefined || isCursor(page.after)
				? store.page(input, page)
				: Effect.fail(new InvalidListingCursor({ cursor: page.after }))
	}),
	{ take: { default: 50, max: MAX_INDEX_PAGE_SIZE } },
)
