import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ErrorMessage, ErrorType, ResourceId } from "../Session/SessionTypes.ts"
import { AutomationId } from "./Automation.id.ts"
import {
	AutomationRunError,
	AutomationTrigger,
	NonNegativeInt,
	PositiveInt,
} from "./AutomationTypes.ts"
import { AutomationRunStepsText } from "./Graph.ts"
import { optionalRunUsage } from "./AutomationWorkflowUsage.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"
import { AutomationRunParent } from "./WorkflowChild.ts"
import { AutomationRunReportSettled } from "./AutomationRunLifecycle.command.ts"

export class AutomationRunFailed extends Domain.Event("automation.run_failed", {
	run: PositiveInt,
	trigger: AutomationTrigger,
	scheduled_at: Schema.NullOr(NonNegativeInt),
	agent_id: Schema.NullOr(ResourceId),
	agent_version: Schema.NullOr(PositiveInt),
	error: AutomationRunError,
	steps: Schema.optionalKey(AutomationRunStepsText),
	workflow_usage: optionalRunUsage,
	rerun_of: Schema.optionalKey(PositiveInt),
	parent: Schema.optionalKey(AutomationRunParent),
}) {}

export class RecordAutomationRunFailed extends Domain.Command("RecordAutomationRunFailed", {
	input: {
		automation_id: AutomationId,
		run_id: ResourceId,
		run: PositiveInt,
		trigger: AutomationTrigger,
		scheduled_at: Schema.NullOr(NonNegativeInt),
		revision: PositiveInt,
		agent_id: Schema.NullOr(ResourceId),
		agent_version: Schema.NullOr(PositiveInt),
		error_type: ErrorType,
		message: ErrorMessage,
		unrecoverable: Schema.Boolean,
		steps: Schema.optionalKey(AutomationRunStepsText),
		workflow_usage: optionalRunUsage,
		rerun_of: Schema.optionalKey(PositiveInt),
		parent: Schema.optionalKey(AutomationRunParent),
	},
	events: [AutomationRunFailed, AutomationPaused, AutomationRunReportSettled],
	rejects: [],
}) {}
