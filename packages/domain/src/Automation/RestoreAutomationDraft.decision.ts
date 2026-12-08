import * as Domain from "@alchemy.run/domain"
import { Automation } from "./Automation.aggregate.ts"
import {
	AutomationDraft,
	AutomationDraftRestored,
	SavedDraftFields,
} from "./AutomationDraft.aggregate.ts"
import {
	canEditDraft,
	draftEditFields,
	draftEditKeys,
	draftEditRefusal,
	draftEditRejections,
} from "./AutomationDraftEdit.ts"
import { PositiveInt } from "./AutomationTypes.ts"
import { AutomationRevisionConflict } from "./UpdateAutomation.command.ts"

export class AutomationDraftAlreadySaved extends Domain.Rejection(
	"AutomationDraftAlreadySaved",
	{},
	{ httpApiStatus: 409, description: "Discard the existing draft before restoring a version." },
) {}

export class AutomationDraftSourceNotEarlier extends Domain.Rejection(
	"AutomationDraftSourceNotEarlier",
	{},
	{ httpApiStatus: 409, description: "Choose an earlier published Automation revision." },
) {}

export class RestoreAutomationDraft extends Domain.Command("RestoreAutomationDraft", {
	input: { ...draftEditFields, ...SavedDraftFields, source_revision: PositiveInt },
	events: [AutomationDraftRestored],
	rejects: [
		...draftEditRejections,
		AutomationDraftAlreadySaved,
		AutomationDraftSourceNotEarlier,
		AutomationRevisionConflict,
	],
}) {}

export class RestoreAutomationDraftDecision extends Domain.Decision(RestoreAutomationDraft, {
	reads: { automation: Automation, draft: AutomationDraft },
	keyOf: draftEditKeys,
	decide: ({ automation, draft }, command) => {
		const refusal = draftEditRefusal(automation.state, draft.state, command)
		if (refusal !== null) {
			return refusal
		}
		if (draft.state.status !== "empty") {
			return new AutomationDraftAlreadySaved()
		}
		if (automation.state.revision !== command.base_revision) {
			return new AutomationRevisionConflict({
				automation_id: automation.id,
				expected_revision: command.base_revision,
				current_revision: automation.state.revision,
			})
		}
		if (command.source_revision >= command.base_revision) {
			return new AutomationDraftSourceNotEarlier()
		}
		return [
			draft.record(
				new AutomationDraftRestored({
					base_revision: command.base_revision,
					source_revision: command.source_revision,
					definition: command.definition,
				}),
			),
		]
	},
	transitions: {
		OnlyTheOwnerCanRestoreIntoTheCurrentEmptyDraft: ({ before, command, events }) =>
			events.length === 0 ||
			(canEditDraft(before.automation, before.draft, command) && before.draft.status === "empty"),
		RestoringStartsADraftFromAnEarlierRevisionOfTheLiveWorkflow: ({
			before,
			after,
			command,
			events,
		}) =>
			events.length === 0 ||
			(after.draft.status === "saved" &&
				after.draft.base_revision === before.automation.revision &&
				after.draft.base_revision === command.base_revision &&
				after.draft.source_revision === command.source_revision &&
				command.source_revision < command.base_revision),
		RestoringRecordsTheSelectedWorkflow: ({ after, command, events }) =>
			events.length === 0 ||
			(after.draft.status === "saved" &&
				after.draft.definition.name === command.definition.name &&
				after.draft.definition.graph === command.definition.graph),
	},
}) {}
