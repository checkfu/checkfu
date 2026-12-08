import * as Domain from "@alchemy.run/domain"
import { Automation } from "./Automation.aggregate.ts"
import {
	AutomationDraft,
	AutomationDraftBaseConflict,
	AutomationDraftSaved,
	SavedDraftFields,
} from "./AutomationDraft.aggregate.ts"
import {
	canEditDraft,
	draftEditFields,
	draftEditKeys,
	draftEditRefusal,
	draftEditRejections,
} from "./AutomationDraftEdit.ts"
import { AutomationRevisionConflict } from "./UpdateAutomation.command.ts"

export class SaveAutomationDraft extends Domain.Command("SaveAutomationDraft", {
	input: { ...draftEditFields, ...SavedDraftFields },
	events: [AutomationDraftSaved],
	rejects: [...draftEditRejections, AutomationRevisionConflict, AutomationDraftBaseConflict],
}) {}

export class SaveAutomationDraftDecision extends Domain.Decision(SaveAutomationDraft, {
	reads: { automation: Automation, draft: AutomationDraft },
	keyOf: draftEditKeys,
	decide: ({ automation, draft }, command) => {
		const refusal = draftEditRefusal(automation.state, draft.state, command)
		if (refusal !== null) {
			return refusal
		}
		if (draft.state.status === "saved" && draft.state.base_revision !== command.base_revision) {
			return new AutomationDraftBaseConflict({
				requested_base: command.base_revision,
				saved_base: draft.state.base_revision,
			})
		}
		if (automation.state.revision !== command.base_revision) {
			return new AutomationRevisionConflict({
				automation_id: automation.id,
				expected_revision: command.base_revision,
				current_revision: automation.state.revision,
			})
		}
		return [
			draft.record(
				new AutomationDraftSaved({
					base_revision: command.base_revision,
					definition: command.definition,
				}),
			),
		]
	},
	transitions: {
		OnlyTheOwnerCanSaveTheCurrentDraft: ({ before, command, events }) =>
			events.length === 0 || canEditDraft(before.automation, before.draft, command),
		AStoredDraftStartsFromTheCurrentLiveRevision: ({ before, after, command, events }) =>
			events.length === 0 ||
			(after.draft.status === "saved" &&
				after.draft.base_revision === before.automation.revision &&
				after.draft.base_revision === command.base_revision),
		SavingRecordsTheSubmittedWorkflow: ({ after, command, events }) =>
			events.length === 0 ||
			(after.draft.status === "saved" &&
				after.draft.definition.name === command.definition.name &&
				after.draft.definition.graph === command.definition.graph),
	},
}) {}
