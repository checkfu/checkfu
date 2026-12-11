import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { ARCHIVED, DELETED, LISTED, ListingStore } from "../Listing/ListingStore.ts"
import type { ListingChange } from "../Listing/ListingStore.ts"
import {
	McpEventSubscription,
	McpEventSubscriptionConfigured,
	McpEventSubscriptionRevoked,
	McpEventSubscriptionSealed,
} from "./McpEventSubscription.aggregate.ts"

export class McpEventSubscriptionListing extends Domain.Projection(
	"McpEventSubscriptionListing",
	{
		from: [McpEventSubscription],
		key: Schema.String,
		keyOf: { McpEventSubscription: ({ source }) => source.id },
		on: [McpEventSubscriptionConfigured, McpEventSubscriptionRevoked, McpEventSubscriptionSealed],
	},
	{ description: "Every managed MCP event subscription, in configuration order, with its status." },
) {}

const STATUS = {
	"mcp_event_subscription.configured": LISTED,
	"mcp_event_subscription.revoked": ARCHIVED,
	"mcp_event_subscription.sealed": DELETED,
} as const

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof McpEventSubscriptionListing>): ListingChange => ({
	kind: "mcp_event_subscription",
	id,
	...(event._tag === "mcp_event_subscription.configured"
		? { workspace_id: event.configuration.workspace_id }
		: {}),
	created_at: DateTime.toEpochMillis(envelope.at),
	agent_id: null,
	status: STATUS[event._tag],
})

export const McpEventSubscriptionListingLive = McpEventSubscriptionListing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		return {
			write: (batch) => store.record(batch.map(changeOf)),
			rewrite: () => Effect.void,
		}
	}),
	{ batch: { size: 100 } },
)
