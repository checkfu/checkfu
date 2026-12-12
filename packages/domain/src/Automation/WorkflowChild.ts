import { MAX_AUTOMATION_CHILD_DEPTH, ResourceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"
import { AutomationResultText } from "./Graph.ts"

export const AutomationRunParent = Schema.Struct({
	run_id: ResourceId,
	activity: Schema.String,
	ancestors: Schema.Array(AutomationId).check(Schema.isMaxLength(MAX_AUTOMATION_CHILD_DEPTH)),
})
export type AutomationRunParent = typeof AutomationRunParent.Type

export const AutomationChildOutcome = Schema.Struct({
	status: Schema.Literals(["started", "succeeded", "skipped", "failed", "cancelled"]),
	result: Schema.optionalKey(AutomationResultText),
	session_id: Schema.optionalKey(ResourceId),
	error: Schema.optionalKey(Schema.String),
})
export type AutomationChildOutcome = typeof AutomationChildOutcome.Type
