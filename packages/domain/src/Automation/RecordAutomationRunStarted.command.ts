import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"
import { ResourceId } from "../Session/SessionTypes.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationTrigger, NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationRunStepsText } from "./Graph.ts"
import { optionalRunUsage } from "./AutomationWorkflowUsage.ts"
import { AutomationRunParent } from "./WorkflowChild.ts"
import { AutomationRunReportSettled } from "./AutomationRunLifecycle.command.ts"

export class AutomationRunStarted extends Domain.Event("automation.run_started", {
	run: PositiveInt,
	session_id: SessionId,
	trigger: AutomationTrigger,
	scheduled_at: Schema.NullOr(NonNegativeInt),
	agent_id: ResourceId,
	agent_version: PositiveInt,
	steps: Schema.optionalKey(AutomationRunStepsText),
	workflow_usage: optionalRunUsage,
	rerun_of: Schema.optionalKey(PositiveInt),
	parent: Schema.optionalKey(AutomationRunParent),
}) {}

export class RecordAutomationRunStarted extends Domain.Command("RecordAutomationRunStarted", {
	input: {
		automation_id: AutomationId,
		run_id: ResourceId,
		run: PositiveInt,
		trigger: AutomationTrigger,
		scheduled_at: Schema.NullOr(NonNegativeInt),
		agent_id: ResourceId,
		agent_version: PositiveInt,
		steps: Schema.optionalKey(AutomationRunStepsText),
		workflow_usage: optionalRunUsage,
		rerun_of: Schema.optionalKey(PositiveInt),
		parent: Schema.optionalKey(AutomationRunParent),
	},
	events: [AutomationRunStarted, AutomationRunReportSettled],
	rejects: [],
}) {}
