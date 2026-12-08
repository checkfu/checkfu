import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ErrorMessage, ErrorType, ResourceId } from "../Session/SessionTypes.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationTrigger, NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationResultText, AutomationRunStepsText } from "./Graph.ts"
import { optionalRunUsage } from "./AutomationWorkflowUsage.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { AutomationRunParent } from "./WorkflowChild.ts"
import {
	AutomationRunReportRouted,
	AutomationRunReportSettled,
} from "./AutomationRunLifecycle.command.ts"

export class AutomationRunRouted extends Domain.Event("automation.run_routed", {
	run: PositiveInt,
	steps: AutomationRunStepsText,
}) {}

const runReportFields = {
	run: PositiveInt,
	trigger: AutomationTrigger,
	scheduled_at: Schema.NullOr(NonNegativeInt),
	agent_id: Schema.NullOr(ResourceId),
	agent_version: Schema.NullOr(PositiveInt),
	steps: AutomationRunStepsText,
	workflow_usage: optionalRunUsage,
	rerun_of: Schema.optionalKey(PositiveInt),
	parent: Schema.optionalKey(AutomationRunParent),
} as const

export class AutomationRunSkipped extends Domain.Event("automation.run_skipped", runReportFields) {}

export class AutomationRunCancelled extends Domain.Event(
	"automation.run_cancelled",
	runReportFields,
) {}

export class AutomationRunCompleted extends Domain.Event("automation.run_completed", {
	...runReportFields,
	result: Schema.optionalKey(AutomationResultText),
}) {}

export const AutomationRunVerdict = Schema.Union([
	Schema.TaggedStruct("Agent", {}),
	Schema.TaggedStruct("Ended", {}),
	Schema.TaggedStruct("Cancelled", {}),
	Schema.TaggedStruct("Completed", { result: Schema.optionalKey(AutomationResultText) }),
	Schema.TaggedStruct("Failed", {
		error_type: ErrorType,
		message: ErrorMessage,
		unrecoverable: Schema.Boolean,
	}),
])
export type AutomationRunVerdict = typeof AutomationRunVerdict.Type

export class RouteAutomationRun extends Domain.Command("RouteAutomationRun", {
	input: {
		automation_id: AutomationId,
		run_id: ResourceId,
		run: PositiveInt,
		trigger: AutomationTrigger,
		scheduled_at: Schema.NullOr(NonNegativeInt),
		revision: PositiveInt,
		agent_id: Schema.NullOr(ResourceId),
		agent_version: Schema.NullOr(PositiveInt),
		steps: AutomationRunStepsText,
		workflow_usage: optionalRunUsage,
		rerun_of: Schema.optionalKey(PositiveInt),
		parent: Schema.optionalKey(AutomationRunParent),
		verdict: AutomationRunVerdict,
	},
	events: [
		AutomationRunRouted,
		AutomationRunSkipped,
		AutomationRunCompleted,
		AutomationRunCancelled,
		AutomationRunFailed,
		AutomationPaused,
		AutomationRunReportRouted,
		AutomationRunReportSettled,
	],
	rejects: [],
}) {}
