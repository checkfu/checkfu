import * as Schema from "effect/Schema"
import { WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import type { AutomationState } from "./Automation.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import {
	AutomationDraftRevisionConflict,
	AutomationDraftUnavailable,
} from "./AutomationDraft.aggregate.ts"
import type { AutomationDraftState } from "./AutomationDraft.aggregate.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"

const DraftEdit = Schema.Struct({
	automation_id: AutomationId,
	workspace_id: WorkspaceId,
	expected_revision: NonNegativeInt,
})
export type DraftEdit = typeof DraftEdit.Type
export const draftEditFields = DraftEdit.fields

export const draftEditRejections = [
	AutomationNotFound,
	AutomationArchivedError,
	AutomationDraftRevisionConflict,
	AutomationDraftUnavailable,
] as const

export const draftEditRefusal = (
	automation: AutomationState,
	draft: AutomationDraftState,
	command: DraftEdit,
) => {
	if (automation.status === "" || automation.workspace_id !== command.workspace_id) {
		return new AutomationNotFound({ automation_id: command.automation_id })
	}
	if (automation.status === "archived") {
		return new AutomationArchivedError({ automation_id: command.automation_id })
	}
	if (draft.status === "sealed") {
		return new AutomationDraftUnavailable()
	}
	if (draft.revision !== command.expected_revision) {
		return new AutomationDraftRevisionConflict({
			expected_revision: command.expected_revision,
			current_revision: draft.revision,
		})
	}
	return null
}

export const canEditDraft = (
	automation: AutomationState,
	draft: AutomationDraftState,
	command: DraftEdit,
) =>
	(automation.status === "active" || automation.status === "paused") &&
	automation.workspace_id === command.workspace_id &&
	draft.status !== "sealed" &&
	draft.revision === command.expected_revision

export const draftEditKeys = ({ automation_id }: DraftEdit) => ({
	automation: automation_id,
	draft: automation_id,
})
