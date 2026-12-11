import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"
import { PositiveInt } from "./AutomationTypes.ts"

const receiptFields = {
	automation_id: AutomationId,
	delivery_digest: Schema.String,
	run: PositiveInt,
}

export class McpEventFiringRecorded extends Domain.Event(
	"mcp_event_firing.recorded",
	receiptFields,
) {}

const McpEventFiringState = Schema.Struct({
	receipt: Schema.NullOr(Schema.Struct(receiptFields)),
})

export class McpEventFiring extends Domain.Aggregate("McpEventFiring", {
	id: Schema.String,
	state: versionedSnapshot({ current: 1, schema: McpEventFiringState }),
	initial: { receipt: null },
	commands: [],
	events: [McpEventFiringRecorded],
	keyOf: () => "",
	transitions: {
		ARecordedFiringKeepsItsReceipt: ({ before, after }) =>
			before.receipt === null ||
			(after.receipt !== null &&
				after.receipt.automation_id === before.receipt.automation_id &&
				after.receipt.delivery_digest === before.receipt.delivery_digest &&
				after.receipt.run === before.receipt.run),
	},
	decide: {},
	evolve: {
		"mcp_event_firing.recorded": (_, { automation_id, delivery_digest, run }) => ({
			receipt: { automation_id, delivery_digest, run },
		}),
	},
}) {}
