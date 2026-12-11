import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { DELETED, LISTED, ListingStore } from "../Listing/ListingStore.ts"
import type { ListingChange } from "../Listing/ListingStore.ts"
import {
	McpEventFiring,
	McpEventFiringErased,
	McpEventFiringRecorded,
} from "./McpEventFiring.aggregate.ts"

export class McpEventFiringListing extends Domain.Projection(
	"McpEventFiringListing",
	{
		from: [McpEventFiring],
		key: Schema.String,
		keyOf: { McpEventFiring: ({ source }) => source.id },
		on: [McpEventFiringRecorded, McpEventFiringErased],
	},
	{ description: "Every recorded MCP event firing receipt, indexed by workspace." },
) {}

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof McpEventFiringListing>): ListingChange | null => {
	const created_at = DateTime.toEpochMillis(envelope.at)
	switch (event._tag) {
		case "mcp_event_firing.recorded":
			return event.workspace_id === null || event.automation_id === null
				? null
				: {
						kind: "mcp_event_firing",
						id,
						workspace_id: event.workspace_id,
						created_at,
						agent_id: event.automation_id,
						status: LISTED,
					}
		case "mcp_event_firing.erased":
			return {
				kind: "mcp_event_firing",
				id,
				created_at,
				agent_id: null,
				status: DELETED,
			}
	}
}

export const McpEventFiringListingLive = McpEventFiringListing.toLayer(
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
								kind: "mcp_event_firing" as const,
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
