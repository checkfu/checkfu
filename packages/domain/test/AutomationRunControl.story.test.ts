import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { Story } from "@alchemy.run/domain/Story"
import { AutomationId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"
import {
	AutomationRunProgress,
	makeAutomationRunProgressReader,
} from "../src/Automation/AutomationRunProgress.view.ts"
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
	AutomationRunWaitResolved,
	OpenAutomationRunWait,
	ResolveAutomationRunWait,
} from "../src/Automation/AutomationRunWait.command.ts"

class WorkflowRunControls extends Domain.Model("WorkflowRunControls", {
	aggregates: [AutomationRunControl],
	views: [AutomationRunProgress],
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
		Story.clock(DateTime.makeUnsafe(1)),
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
		Story.clock(DateTime.makeUnsafe(200)),
		Story.when(new CloseAutomationRunExecution({ run_id: run.id, stop: "finished" })),
		Story.then(run, new AutomationRunExecutionClosed({ stop: "cancelled" })),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 2, step })),
		Story.then(run),
		Story.state(run, { step_count: 1, wait: null, resolution: null, stop: "cancelled" }),
	),
)

it.effect("uses the committed clock when a wait reply reaches its step deadline", () =>
	story(
		Story.clock(DateTime.makeUnsafe(1)),
		Story.when(new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 })),
		Story.then(run, new AutomationRunExecutionOpened({ ...firing, deadline: 200 })),
		Story.when(new OpenAutomationRunWait({ run_id: run.id, ...firing, wait })),
		Story.then(run, new AutomationRunWaitOpened({ ...firing, wait })),
		Story.clock(DateTime.makeUnsafe(wait.deadline)),
		Story.when(
			new ResolveAutomationRunWait({
				run_id: run.id,
				node: wait.node,
				resolution: "cancelled",
				at: wait.deadline - 1,
			}),
		),
		Story.then(run),
		Story.when(
			new ResolveAutomationRunWait({
				run_id: run.id,
				node: wait.node,
				resolution: "approved",
				at: wait.deadline - 1,
			}),
		),
		Story.then(run, new AutomationRunWaitResolved({ node: wait.node, resolution: "timed_out" })),
	),
)

it.effect("reads only the steps visible at the captured run revision", () => {
	const platform = InMemory.make({ manual: true })
	return Effect.gen(function* () {
		const controls = yield* AutomationRunControl
		const progress = yield* makeAutomationRunProgressReader
		yield* controls.send(
			new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 }),
		)
		yield* controls.send(new RecordAutomationRunStep({ run_id: run.id, position: 1, step }))
		const captured = yield* controls.get(run.id)
		const later = encodeRecordedStep({
			node: "after",
			type: "end",
			exit: null,
			started_at: 3,
			finished_at: 4,
		})
		yield* controls.send(new RecordAutomationRunStep({ run_id: run.id, position: 2, step: later }))
		yield* platform.control.drain
		expect((yield* progress(run.id, captured.step_count ?? 0)).map(({ node }) => node)).toEqual([
			"policy",
		])
		expect((yield* progress(run.id, 2)).map(({ node }) => node)).toEqual(["policy", "after"])
	}).pipe(
		Effect.scoped,
		Effect.provide(WorkflowRunControls.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.effect(
	"uses the committed workflow deadline when a wait reply or completion arrives late",
	() => {
		const approval = { ...wait, deadline: 400 }
		return story(
			Story.clock(DateTime.makeUnsafe(1)),
			Story.when(new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 })),
			Story.then(run, new AutomationRunExecutionOpened({ ...firing, deadline: 200 })),
			Story.when(new OpenAutomationRunWait({ run_id: run.id, ...firing, wait: approval })),
			Story.then(run, new AutomationRunWaitOpened({ ...firing, wait: approval })),
			Story.clock(DateTime.makeUnsafe(200)),
			Story.when(
				new ResolveAutomationRunWait({
					run_id: run.id,
					node: approval.node,
					resolution: "approved",
					at: 199,
				}),
			),
			Story.then(run),
			Story.when(new RequestAutomationRunCancellation({ run_id: run.id })),
			Story.then(run),
			Story.when(new CloseAutomationRunExecution({ run_id: run.id, stop: "finished" })),
			Story.then(run, new AutomationRunExecutionClosed({ stop: "timed_out" })),
			Story.state(run, { wait: null, resolution: null, stop: "timed_out" }),
		)
	},
)
