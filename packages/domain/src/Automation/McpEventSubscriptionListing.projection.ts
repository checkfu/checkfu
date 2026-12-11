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
	McpEventSubscriptionErased,
	McpEventSubscriptionRevoked,
} from "./McpEventSubscription.aggregate.ts"

export class McpEventSubscriptionListing extends Domain.Projection(
	"McpEventSubscriptionListing",
	{
		from: [McpEventSubscription],
		key: Schema.String,
		keyOf: { McpEventSubscription: ({ source }) => source.id },
		on: [McpEventSubscriptionConfigured, McpEventSubscriptionRevoked, McpEventSubscriptionErased],
	},
	{ description: "Every managed MCP event subscription, indexed by workspace." },
) {}

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof McpEventSubscriptionListing>): ListingChange | null => {
	const created_at = DateTime.toEpochMillis(envelope.at)
	switch (event._tag) {
		case "mcp_event_subscription.configured":
			return {
				kind: "mcp_event_subscription",
				id,
				workspace_id: event.configuration.workspace_id,
				created_at,
				agent_id: event.configuration.automation_id,
				status: LISTED,
			}
		case "mcp_event_subscription.revoked":
			return {
				kind: "mcp_event_subscription",
				id,
				created_at,
				agent_id: null,
				status: ARCHIVED,
			}
		case "mcp_event_subscription.erased":
			return {
				kind: "mcp_event_subscription",
				id,
				created_at,
				agent_id: null,
				status: DELETED,
			}
	}
}

export const McpEventSubscriptionListingLive = McpEventSubscriptionListing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		return {
			write: (batch) => {
				const changes = batch.flatMap((entry) => {
					const change = changeOf(entry)
					return change === null ? [] : [change]
				})
				return changes.length === 0 ? Effect.void : store.record(changes)
			},
			rewrite: (batch) =>
				batch.length === 0
					? Effect.void
					: store.record(
							batch.map(({ key, envelope }) => ({
								kind: "mcp_event_subscription" as const,
								id: key,
								created_at: DateTime.toEpochMillis(envelope.at),
								agent_id: null,
								status: DELETED,
							})),
						),
		}
	}),
	{ batch: { size: 100 } },
)
