import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import * as Schema from "effect/Schema"
import { WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { AutomationSamplePin, AutomationSamplePinChanged } from "./AutomationSamplePin.aggregate.ts"
import { NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationReplayDeliveryChanged } from "./RunAutomation.command.ts"

export class AutomationSamplePinRevisionConflict extends Domain.Rejection(
	"AutomationSamplePinRevisionConflict",
	{ expected_revision: NonNegativeInt, current_revision: NonNegativeInt },
) {}

export class AutomationSampleDeliveryUnavailable extends Domain.Rejection(
	"AutomationSampleDeliveryUnavailable",
	{ automation_id: AutomationId },
) {}

export class UpdateAutomationSamplePin extends Domain.Command("UpdateAutomationSamplePin", {
	input: {
		automation_id: AutomationId,
		workspace_id: WorkspaceId,
		expected_revision: NonNegativeInt,
		expected_delivery_erasure_revision: NonNegativeInt,
		run: Schema.NullOr(PositiveInt),
	},
	events: [AutomationSamplePinChanged],
	rejects: [
		AutomationNotFound,
		AutomationArchivedError,
		AutomationSamplePinRevisionConflict,
		AutomationReplayDeliveryChanged,
		AutomationSampleDeliveryUnavailable,
	],
}) {}

export class UpdateAutomationSamplePinDecision extends Domain.Decision(UpdateAutomationSamplePin, {
	reads: { automation: Automation, pin: AutomationSamplePin },
	keyOf: ({ automation_id }) => ({ automation: automation_id, pin: automation_id }),
	decide: ({ automation, pin }, command) => {
		const {
			automation_id,
			workspace_id,
			expected_revision,
			expected_delivery_erasure_revision,
			run,
		} = command
		if (automation.state.status === "" || automation.state.workspace_id !== workspace_id) {
			return new AutomationNotFound({ automation_id })
		}
		if (automation.state.status === "archived") {
			return new AutomationArchivedError({ automation_id })
		}
		if (pin.state.status === "sealed") {
			return new AutomationSampleDeliveryUnavailable({ automation_id })
		}
		if (pin.state.revision !== expected_revision) {
			return new AutomationSamplePinRevisionConflict({
				expected_revision,
				current_revision: pin.state.revision,
			})
		}
		if (run !== null) {
			if (run > automation.state.runs) {
				return new AutomationSampleDeliveryUnavailable({ automation_id })
			}
			if (
				expected_delivery_erasure_revision !== (automation.state.delivery_erasure_revision ?? 0)
			) {
				return new AutomationReplayDeliveryChanged({ automation_id })
			}
		}
		const pinned = pin.state.status === "pinned" ? pin.state.run : null
		return pinned === run ? [] : [pin.record(new AutomationSamplePinChanged({ run }))]
	},
	transitions: {
		OnlyTheCurrentWorkspaceRevisionCanChangeASamplePin: ({ before, command, events }) =>
			events.length === 0 ||
			Boolean.every([
				Boolean.some([
					before.automation.status === "active",
					before.automation.status === "paused",
				]),
				before.automation.workspace_id === command.workspace_id,
				before.pin.status !== "sealed",
				before.pin.revision === command.expected_revision,
			]),
		APinNamesAnAutomationRunAtTheCurrentErasureRevision: ({ before, command, events }) =>
			events.length === 0 ||
			command.run === null ||
			Boolean.every([
				command.run <= before.automation.runs,
				command.expected_delivery_erasure_revision ===
					(before.automation.delivery_erasure_revision ?? 0),
			]),
	},
}) {}
