import * as Domain from "@alchemy.run/domain"
import { ResourceId } from "@checkfu/sdk/Schemas"
import { AutomationId } from "./Automation.id.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import {
	AutomationSessionCursorBusy,
	AutomationSessionCursors,
	AutomationSessionCursorsClaimed,
} from "./AutomationSessionCursors.aggregate.ts"

export class ClaimAutomationSessionCursors extends Domain.Command("ClaimAutomationSessionCursors", {
	input: { automation_id: AutomationId, run_id: ResourceId },
	events: [AutomationSessionCursorsClaimed],
	rejects: [AutomationSessionCursorBusy],
}) {}

export class ClaimAutomationSessionCursorsDecision extends Domain.Decision(
	ClaimAutomationSessionCursors,
	{
		reads: { cursors: AutomationSessionCursors, run: AutomationRunControl },
		keyOf: (command) => ({ cursors: command.automation_id, run: command.run_id }),
		decide: ({ cursors, run }, command) => {
			if (
				cursors.state.sealed ||
				run.state.stop !== undefined ||
				run.state.execution_deadline === undefined ||
				run.state.cancellation_requested === true
			) {
				return new AutomationSessionCursorBusy()
			}
			if (cursors.state.owner === command.run_id) {
				return []
			}
			return cursors.state.owner === null
				? [cursors.record(new AutomationSessionCursorsClaimed({ run_id: command.run_id }))]
				: new AutomationSessionCursorBusy()
		},
		transitions: {
			OnlyAnOpenRunClaimsAnUnownedCursor: ({ before, after, command }) =>
				before.cursors.owner === after.cursors.owner ||
				(before.cursors.owner === null &&
					!before.cursors.sealed &&
					before.run.stop === undefined &&
					before.run.execution_deadline !== undefined &&
					before.run.cancellation_requested !== true &&
					after.cursors.owner === command.run_id),
		},
	},
) {}
