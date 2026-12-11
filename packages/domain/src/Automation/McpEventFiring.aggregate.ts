import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"
import { AutomationId } from "./Automation.id.ts"
import { PositiveInt } from "./AutomationTypes.ts"

const receiptFields = {
	workspace_id: WorkspaceId,
	automation_id: AutomationId,
	delivery_digest: Schema.String,
	run: PositiveInt,
}

export class McpEventFiringRecorded extends Domain.Event(
	"mcp_event_firing.recorded",
	receiptFields,
) {}

export class McpEventFiringSealed extends Domain.Event("mcp_event_firing.sealed", {}) {}

export class SealMcpEventFiring extends Domain.Command("SealMcpEventFiring", {
	input: { receipt_id: Schema.String },
	events: [McpEventFiringSealed],
}) {}

const McpEventFiringState = Schema.Struct({
	receipt: Schema.NullOr(Schema.Struct(receiptFields)),
	sealed: Schema.Boolean,
})

export class McpEventFiring extends Domain.Aggregate("McpEventFiring", {
	id: Schema.String,
	state: versionedSnapshot({ current: 1, schema: McpEventFiringState }),
	initial: { receipt: null, sealed: false },
	commands: [SealMcpEventFiring],
	events: [McpEventFiringRecorded],
	keyOf: (command) => command.receipt_id,
	invariants: {
		SealedFiringHoldsNoReceipt: ({ sealed, receipt }) => !sealed || receipt === null,
	},
	transitions: {
		SealedFiringStaysSealed: ({ before, after }) => !before.sealed || after.sealed,
		ARecordedFiringKeepsItsReceipt: ({ before, after }) =>
			before.receipt === null ||
			after.sealed ||
			(after.receipt !== null &&
				after.receipt.workspace_id === before.receipt.workspace_id &&
				after.receipt.automation_id === before.receipt.automation_id &&
				after.receipt.delivery_digest === before.receipt.delivery_digest &&
				after.receipt.run === before.receipt.run),
	},
	decide: {
		SealMcpEventFiring: (state) => (state.sealed ? [] : [new McpEventFiringSealed({})]),
	},
	evolve: {
		"mcp_event_firing.recorded": (
			state,
			{ workspace_id, automation_id, delivery_digest, run },
		) => ({
			...state,
			receipt: { workspace_id, automation_id, delivery_digest, run },
		}),
		"mcp_event_firing.sealed": () => ({
			receipt: null,
			sealed: true,
		}),
	},
}) {}

export class EraseMcpEventFiring extends Domain.Rewrite("EraseMcpEventFiring", {
	of: McpEventFiring,
	events: {
		"mcp_event_firing.recorded": (event) =>
			new McpEventFiringRecorded({
				workspace_id: event.workspace_id,
				automation_id: event.automation_id,
				delivery_digest: "",
				run: event.run,
			}),
	},
}) {}
