import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import type { AutomationId } from "./Automation.id.ts"
import {
	AutomationDraft,
	AutomationDraftRestored,
	AutomationDraftSaved,
	SealAutomationDraft,
} from "./AutomationDraft.aggregate.ts"

export class EraseAutomationDraft extends Domain.Rewrite("EraseAutomationDraft", {
	of: AutomationDraft,
	events: {
		"automation_draft.saved": ({ base_revision }) =>
			new AutomationDraftSaved({ base_revision, definition: null }),
		"automation_draft.restored": ({ base_revision, source_revision }) =>
			new AutomationDraftRestored({ base_revision, source_revision, definition: null }),
	},
}) {}

export const makeEraseAutomationDraft = Effect.gen(function* () {
	const drafts = yield* AutomationDraft
	return Effect.fnUntraced(function* (automation_id: AutomationId, rewriteId: string) {
		yield* drafts.send(new SealAutomationDraft({ automation_id }))
		const receipt = yield* drafts.rewrite(automation_id, new EraseAutomationDraft(), { rewriteId })
		yield* drafts.rewritten(receipt)
		return receipt
	})
})
