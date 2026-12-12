import { AutomationDraftDocument } from "@checkfu/sdk/Api"
import { Schema } from "effect"

export const WorkflowDraftEditorContext = Schema.Struct({
	scope: Schema.String,
	revision: Schema.Finite,
	base_revision: Schema.Finite,
	definition: Schema.toEncoded(AutomationDraftDocument),
})
