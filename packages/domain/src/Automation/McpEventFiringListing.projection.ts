import * as Domain from "@alchemy.run/domain"
import type * as Projection from "@alchemy.run/domain/Projection"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { DELETED, LISTED, ListingStore } from "../Listing/ListingStore.ts"
import type { ListingChange } from "../Listing/ListingStore.ts"
import {
	McpEventFiring,
	McpEventFiringRecorded,
	McpEventFiringSealed,
} from "./McpEventFiring.aggregate.ts"

export class McpEventFiringListing extends Domain.Projection(
	"McpEventFiringListing",
	{
		from: [McpEventFiring],
		key: Schema.String,
		keyOf: { McpEventFiring: ({ source }) => source.id },
		on: [McpEventFiringRecorded, McpEventFiringSealed],
	},
	{ description: "Every recorded MCP event firing receipt, in creation order, with its status." },
) {}

const STATUS = {
	"mcp_event_firing.recorded": LISTED,
	"mcp_event_firing.sealed": DELETED,
} as const

const changeOf = ({
	key: id,
	event,
	envelope,
}: Projection.InputOf<typeof McpEventFiringListing>): ListingChange => ({
	kind: "mcp_event_firing",
	id,
	...(event._tag === "mcp_event_firing.recorded" ? { workspace_id: event.workspace_id } : {}),
	created_at: DateTime.toEpochMillis(envelope.at),
	agent_id: null,
	status: STATUS[event._tag],
})

export const McpEventFiringListingLive = McpEventFiringListing.toLayer(
	Effect.gen(function* () {
		const store = yield* ListingStore
		return {
			write: (batch) => store.record(batch.map(changeOf)),
			rewrite: () => Effect.void,
		}
	}),
	{ batch: { size: 100 } },
)
