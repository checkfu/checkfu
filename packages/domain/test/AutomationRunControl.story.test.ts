import * as Domain from "@alchemy.run/domain"
import { Story } from "@alchemy.run/domain/Story"
import { AutomationId } from "@checkfu/sdk/Schemas"
import { it } from "@effect/vitest"
import * as Layer from "effect/Layer"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"
import {
	AutomationRunCancellationRequested,
	AutomationRunExecutionClosed,
	AutomationRunExecutionOpened,
	AutomationRunStepRecorded,
	CloseAutomationRunExecution,
	encodeRecordedStep,
	OpenAutomationRunExecution,
	RecordAutomationRunStep,
	RequestAutomationRunCancellation,
} from "../src/Automation/AutomationRunLifecycle.command.ts"
import {
	AutomationRunWaitOpened,
	OpenAutomationRunWait,
	ResolveAutomationRunWait,
} from "../src/Automation/AutomationRunWait.command.ts"

class WorkflowRunControls extends Domain.Model("WorkflowRunControls", {
	aggregates: [AutomationRunControl],
}) {}

const story = Story.make(WorkflowRunControls, { layer: Layer.empty })
const run = AutomationRunControl.ref("arun_auto_controls_1")
const firing = { automation_id: AutomationId.make("auto_controls"), trigger: "manual" } as const
const step = encodeRecordedStep({
	node: "policy",
	type: "if",
	exit: "case_1",
	started_at: 1,
	finished_at: 2,
})
const wait = {
	node: "approve",
	kind: "approval",
	message: "Confirm the result",
	deadline: 100,
} as const

it.effect("keeps the recorded path and gives an accepted stop precedence over a late result", () =>
	story(
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 2, step })),
		Story.then(run),
		Story.when(new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 })),
		Story.then(run, new AutomationRunExecutionOpened({ ...firing, deadline: 200 })),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 1, step })),
		Story.then(run, new AutomationRunStepRecorded({ position: 1, step })),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 1, step })),
		Story.then(run),
		Story.when(
			new OpenAutomationRunWait({
				run_id: run.id,
				automation_id: AutomationId.make("auto_controls"),
				trigger: "manual",
				wait,
			}),
		),
		Story.then(
			run,
			new AutomationRunWaitOpened({
				automation_id: AutomationId.make("auto_controls"),
				trigger: "manual",
				wait,
			}),
		),
		Story.when(new RequestAutomationRunCancellation({ run_id: run.id })),
		Story.then(run, new AutomationRunCancellationRequested({})),
		Story.when(
			new ResolveAutomationRunWait({
				run_id: run.id,
				node: wait.node,
				resolution: "approved",
				at: 2,
			}),
		),
		Story.then(run),
		Story.when(new CloseAutomationRunExecution({ run_id: run.id, stop: "finished" })),
		Story.then(run, new AutomationRunExecutionClosed({ stop: "cancelled" })),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 2, step })),
		Story.then(run),
		Story.state(run, { step_count: 1, wait: null, resolution: null, stop: "cancelled" }),
	),
)
