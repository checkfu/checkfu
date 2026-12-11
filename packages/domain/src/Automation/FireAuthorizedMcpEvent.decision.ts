import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"
import { Automation, firingLimitReached, manualAutomationFired } from "./Automation.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"
import { automationFiringLimit } from "./AutomationFiringLimits.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { PositiveInt } from "./AutomationTypes.ts"
import { AutomationDelivery } from "./Graph.ts"
import { McpEventFiring, McpEventFiringRecorded } from "./McpEventFiring.aggregate.ts"
import { AutomationFired, AutomationFiringLimitReached } from "./RunAutomation.command.ts"

export class McpEventFiringConflict extends Domain.Rejection("McpEventFiringConflict", {}) {}

export class FireAuthorizedMcpEvent extends Domain.Command("FireAuthorizedMcpEvent", {
	input: {
		receipt_id: Schema.String,
		automation_id: AutomationId,
		workspace_id: WorkspaceId,
		delivery_digest: Schema.String,
		delivery: Schema.Struct({
			...AutomationDelivery.fields,
			source: Schema.Literal("mcp"),
		}),
	},
	events: [AutomationFired, McpEventFiringRecorded],
	rejects: [AutomationNotFound, AutomationFiringLimitReached, McpEventFiringConflict],
	reply: { run: Schema.NullOr(PositiveInt) },
}) {}

export class FireAuthorizedMcpEventDecision extends Domain.Decision(FireAuthorizedMcpEvent, {
	reads: { automation: Automation, firing: McpEventFiring },
	keyOf: (command) => ({ automation: command.automation_id, firing: command.receipt_id }),
	decide: ({ automation, firing }, command, context) => {
		const state = automation.state
		if (
			state.workspace_id !== command.workspace_id ||
			state.status === "" ||
			state.status === "archived" ||
			state.awaiting_session_receipt === true
		) {
			return new AutomationNotFound({ automation_id: command.automation_id })
		}
		if (firing.state.erased) {
			return new McpEventFiringConflict()
		}
		const receipt = firing.state.receipt
		if (receipt !== null) {
			return receipt.workspace_id === command.workspace_id &&
				receipt.automation_id === command.automation_id &&
				receipt.delivery_digest === command.delivery_digest
				? []
				: new McpEventFiringConflict()
		}
		const limit = automationFiringLimit(state, DateTime.toEpochMillis(context.now))
		if (limit !== null) {
			return firingLimitReached(state, command.automation_id, limit)
		}
		const fired = manualAutomationFired(state, command.automation_id, {
			delivery: command.delivery,
		})
		return [
			automation.record(fired),
			firing.record(
				new McpEventFiringRecorded({
					workspace_id: command.workspace_id,
					automation_id: command.automation_id,
					delivery_digest: command.delivery_digest,
					run: fired.run,
				}),
			),
		]
	},
	reply: ({ firing }) => ({ run: firing.receipt?.run ?? null }),
	transitions: {
		OnlyAnUnconsumedReceiptCanStartARun: ({ before, after }) =>
			after.automation.runs === before.automation.runs ||
			(!before.firing.erased && before.firing.receipt === null),
		ARunAndItsReceiptCommitTogether: ({ before, after, command }) =>
			(after.automation.runs === before.automation.runs) ===
				(before.firing.erased || before.firing.receipt !== null || after.firing.receipt === null) &&
			(after.automation.runs === before.automation.runs ||
				(after.firing.receipt?.run === after.automation.runs &&
					after.firing.receipt?.workspace_id === command.workspace_id &&
					after.firing.receipt?.automation_id === command.automation_id &&
					after.firing.receipt?.delivery_digest === command.delivery_digest)),
		AConsumedReceiptFiresOnlyAnEligibleAutomationOfItsWorkspace: ({ before, after, command }) =>
			after.automation.runs === before.automation.runs ||
			(before.automation.workspace_id === command.workspace_id &&
				before.automation.status !== "" &&
				before.automation.status !== "archived" &&
				before.automation.awaiting_session_receipt !== true),
	},
}) {}
