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

export class McpEventFiringRecorded extends Domain.Event("mcp_event_firing.recorded", {
	workspace_id: Schema.NullOr(WorkspaceId),
	automation_id: Schema.NullOr(AutomationId),
	delivery_digest: Schema.String,
	run: PositiveInt,
}) {}

export class McpEventFiringErased extends Domain.Event("mcp_event_firing.erased", {}) {}

export class EraseMcpEventFiring extends Domain.Command("EraseMcpEventFiring", {
	input: { receipt_id: Schema.String },
	events: [McpEventFiringErased],
}) {}

const McpEventFiringState = Schema.Struct({
	erased: Schema.Boolean,
	receipt: Schema.NullOr(Schema.Struct(receiptFields)),
})

export class McpEventFiring extends Domain.Aggregate("McpEventFiring", {
	id: Schema.String,
	state: versionedSnapshot({ current: 1, schema: McpEventFiringState }),
	initial: { erased: false, receipt: null },
	commands: [EraseMcpEventFiring],
	events: [McpEventFiringRecorded],
	keyOf: (command) => command.receipt_id,
	invariants: {
		AnErasedFiringHoldsNoReceipt: ({ erased, receipt }) => !erased || receipt === null,
	},
	transitions: {
		AnErasedFiringStaysErased: ({ before, after }) => !before.erased || after.erased,
		ARecordedFiringKeepsItsReceipt: ({ before, after, events }) =>
			events.some((event) => event._tag === "mcp_event_firing.erased") ||
			before.receipt === null ||
			(after.receipt !== null &&
				after.receipt.workspace_id === before.receipt.workspace_id &&
				after.receipt.automation_id === before.receipt.automation_id &&
				after.receipt.delivery_digest === before.receipt.delivery_digest &&
				after.receipt.run === before.receipt.run),
	},
	decide: {
		EraseMcpEventFiring: (state) => (state.erased ? [] : [new McpEventFiringErased({})]),
	},
	evolve: {
		"mcp_event_firing.recorded": (state, { workspace_id, automation_id, delivery_digest, run }) =>
			workspace_id === null || automation_id === null
				? { erased: true, receipt: null }
				: {
						erased: state.erased,
						receipt: { workspace_id, automation_id, delivery_digest, run },
					},
		"mcp_event_firing.erased": () => ({ erased: true, receipt: null }),
	},
}) {}

export class RedactMcpEventFiring extends Domain.Rewrite("RedactMcpEventFiring", {
	of: McpEventFiring,
	events: {
		"mcp_event_firing.recorded": () =>
			new McpEventFiringRecorded({
				workspace_id: null,
				automation_id: null,
				delivery_digest: "",
				run: 1,
			}),
	},
}) {}
