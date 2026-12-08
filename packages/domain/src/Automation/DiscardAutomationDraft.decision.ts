import * as Domain from "@alchemy.run/domain"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationDraft, AutomationDraftDiscarded } from "./AutomationDraft.aggregate.ts"
import {
	canEditDraft,
	draftEditFields,
	draftEditKeys,
	draftEditRefusal,
	draftEditRejections,
} from "./AutomationDraftEdit.ts"

export class DiscardAutomationDraft extends Domain.Command("DiscardAutomationDraft", {
	input: draftEditFields,
	events: [AutomationDraftDiscarded],
	rejects: draftEditRejections,
}) {}

export class DiscardAutomationDraftDecision extends Domain.Decision(DiscardAutomationDraft, {
	reads: { automation: Automation, draft: AutomationDraft },
	keyOf: draftEditKeys,
	decide: ({ automation, draft }, command) => {
		const refusal = draftEditRefusal(automation.state, draft.state, command)
		if (refusal !== null) {
			return refusal
		}
		return draft.state.status === "saved" ? [draft.record(new AutomationDraftDiscarded({}))] : []
	},
	transitions: {
		OnlyTheOwnerCanDiscardTheCurrentDraft: ({ before, after, command, events }) =>
			events.length === 0 ||
			(canEditDraft(before.automation, before.draft, command) &&
				before.draft.status === "saved" &&
				after.draft.status === "empty"),
	},
}) {}
