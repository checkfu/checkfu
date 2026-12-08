import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_AUTOMATION_INFLIGHT_RUNS,
	MAX_AUTOMATION_PARALLEL_BRANCHES,
} from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import { AutomationId, automationRunId } from "../src/Automation/Automation.id.ts"
import {
	AutomationRunControl,
	parallelWorkflowChildren,
} from "../src/Automation/AutomationRunControl.aggregate.ts"
import { RecordAutomationRunStartedDecision } from "../src/Automation/RecordAutomationRunStarted.decision.ts"
import {
	OpenAutomationRunExecution,
	ReleaseWorkflowChild,
	RequestAutomationRunCancellation,
} from "../src/Automation/AutomationRunLifecycle.command.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import { RecordAutomationRunStarted } from "../src/Automation/RecordAutomationRunStarted.command.ts"
import { RunAutomation } from "../src/Automation/RunAutomation.command.ts"
import { WorkspaceId } from "../src/Workspaces/Workspace.id.ts"
import {
	StartParallelWorkflowChild,
	StartParallelWorkflowChildDecision,
	StartWorkflowChild,
	StartWorkflowChildDecision,
} from "../src/Automation/WorkflowDelegation.decisions.ts"

class WorkflowChildAdmission extends Domain.Model("WorkflowChildAdmission", {
	aggregates: [Automation, AutomationRunControl],
	decisions: [
		StartWorkflowChildDecision,
		StartParallelWorkflowChildDecision,
		RecordAutomationRunStartedDecision,
	],
}) {}

it.effect(
	"commits one child and its parent ownership together across retries and cancellation",
	() => {
		let now = 1000
		const platform = InMemory.make({ now: () => now })
		const child = AutomationId.make("auto_child")
		const parent = AutomationId.make("auto_parent")
		const run_id = automationRunId(parent, 1)
		const firing = new StartWorkflowChild({
			automation_id: child,
			position: 1,
			parent: { run_id, activity: "child", ancestors: [parent] },
			delivery: { source: "manual", body: "null" },
		})
		return Effect.gen(function* () {
			const automations = yield* Automation
			const controls = yield* AutomationRunControl
			const children = yield* StartWorkflowChildDecision
			yield* automations.send(
				new CreateAutomation({
					automation_id: child,
					name: "Child",
					description: null,
					agent_id: "agent_1",
					agent_version: 1,
					environment_id: "env_1",
					text: "Process",
					schedule: null,
				}),
			)
			expect((yield* children.send(firing, { commandId: "before-open" })).events).toEqual([])
			yield* controls.send(
				new OpenAutomationRunExecution({
					run_id,
					automation_id: parent,
					trigger: "manual",
					deadline: 2000,
				}),
			)
			const send = children.send(firing, { commandId: "first-child" })
			const [first, repeated] = yield* Effect.all([send, send], { concurrency: "unbounded" })
			const childRun = automationRunId(child, 1)
			expect(first.events).toMatchObject([
				{ _tag: "automation.fired", run: 1, parent: { run_id } },
				{
					_tag: "automation_run.delegation_started",
					position: 1,
					delegation: { type: "child", run_id: childRun },
				},
			])
			expect(repeated).toEqual(first)
			yield* controls.send(new RequestAutomationRunCancellation({ run_id }))
			expect(
				(yield* controls.send(new ReleaseWorkflowChild({ run_id, child_run_id: childRun }))).events,
			).toEqual([])
			expect((yield* children.send(firing, { commandId: "after-cancel" })).events).toEqual([])
			expect((yield* controls.get(run_id)).delegation).toEqual({ type: "child", run_id: childRun })
			const cancelledBeforeAdmission = automationRunId(parent, 2)
			yield* controls.send(
				new OpenAutomationRunExecution({
					run_id: cancelledBeforeAdmission,
					automation_id: parent,
					trigger: "manual",
					deadline: 2000,
				}),
			)
			yield* controls.send(
				new RequestAutomationRunCancellation({ run_id: cancelledBeforeAdmission }),
			)
			const refused = yield* children.send(
				new StartWorkflowChild({
					automation_id: child,
					position: 1,
					delivery: firing.delivery,
					parent: { ...firing.parent, run_id: cancelledBeforeAdmission },
				}),
				{ commandId: "cancel-won" },
			)
			expect(refused.events).toEqual([])
			const expired = automationRunId(parent, 3)
			yield* controls.send(
				new OpenAutomationRunExecution({
					run_id: expired,
					automation_id: parent,
					trigger: "manual",
					deadline: 2000,
				}),
			)
			now = 2000
			const tooLate = yield* children.send(
				new StartWorkflowChild({
					automation_id: child,
					position: 1,
					delivery: firing.delivery,
					parent: { ...firing.parent, run_id: expired },
				}),
				{ commandId: "deadline-won" },
			)
			expect(tooLate.events).toEqual([])
			expect((yield* automations.get(child)).runs).toBe(1)

			// Fill the real ledger beyond the symbolic proof's short-list bound.
			const limit = MAX_AUTOMATION_INFLIGHT_RUNS
			for (let run = 1; run < limit; run += 1) {
				yield* automations.send(new RunAutomation({ automation_id: child }))
			}
			const atCapacity = automationRunId(parent, 4)
			yield* controls.send(
				new OpenAutomationRunExecution({
					run_id: atCapacity,
					automation_id: parent,
					trigger: "manual",
					deadline: 3000,
				}),
			)
			const admission = new StartWorkflowChild({
				automation_id: child,
				position: 1,
				delivery: firing.delivery,
				parent: { ...firing.parent, run_id: atCapacity },
			})
			expect((yield* children.send(admission, { commandId: "at-capacity" })).events).toEqual([])
			expect((yield* controls.get(atCapacity)).delegation).toBeUndefined()
			yield* (yield* RecordAutomationRunStartedDecision).send(
				new RecordAutomationRunStarted({
					automation_id: child,
					run_id: automationRunId(child, limit),
					run: limit,
					trigger: "manual",
					scheduled_at: null,
					agent_id: "agent_1",
					agent_version: 1,
				}),
			)
			expect(
				(yield* children.send(admission, { commandId: "after-out-of-order-report" })).events,
			).toMatchObject([
				{ _tag: "automation.fired", run: limit + 1 },
				{ _tag: "automation_run.delegation_started" },
			])
			const after = yield* automations.get(child)
			expect(after.runs - after.reported).toBe(limit)
			expect(after.runs).toBe(limit + 1)
		}).pipe(
			Effect.scoped,
			Effect.provide(WorkflowChildAdmission.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
		)
	},
)

it.effect("a late child release keeps the next child at the same step", () =>
	Effect.gen(function* () {
		const automations = yield* Automation
		const controls = yield* AutomationRunControl
		const children = yield* StartWorkflowChildDecision
		const child = AutomationId.make("auto_each_child")
		const parent = AutomationId.make("auto_each_parent")
		const run_id = automationRunId(parent, 1)
		yield* automations.send(
			new CreateAutomation({
				automation_id: child,
				name: "Child",
				description: null,
				agent_id: "agent_1",
				agent_version: 1,
				environment_id: "env_1",
				text: "Process",
				schedule: null,
			}),
		)
		yield* controls.send(
			new OpenAutomationRunExecution({
				run_id,
				automation_id: parent,
				trigger: "manual",
				deadline: 2000,
			}),
		)
		const start = (index: number) =>
			children.send(
				new StartWorkflowChild({
					automation_id: child,
					position: 1,
					parent: { run_id, activity: `each/${index}`, ancestors: [parent] },
					delivery: { source: "manual", body: "null" },
				}),
			)
		const first = automationRunId(child, 1)
		const next = automationRunId(child, 2)
		yield* start(0)
		expect((yield* start(1)).events).toEqual([])
		const release = new ReleaseWorkflowChild({ run_id, child_run_id: first })
		expect((yield* controls.send(release)).events).toMatchObject([
			{ _tag: "automation_run.child_released", child_run_id: first },
		])
		expect((yield* start(1)).events).toMatchObject([
			{ _tag: "automation.fired", run: 2 },
			{ _tag: "automation_run.delegation_started", delegation: { type: "child", run_id: next } },
		])
		expect((yield* controls.send(release)).events).toEqual([])
		expect((yield* controls.get(run_id)).delegation).toMatchObject({ type: "child", run_id: next })
	}).pipe(
		Effect.provide(
			WorkflowChildAdmission.layer(Layer.empty).pipe(
				Layer.provide(InMemory.make({ now: () => 1000 }).layer),
			),
		),
	),
)

it.effect("claims each parallel branch once within its owner's workspace and branch limit", () => {
	const platform = InMemory.make({ now: () => 1000 })
	const child = AutomationId.make("auto_child")
	const parent = AutomationId.make("auto_parent")
	const run_id = automationRunId(parent, 1)
	const start = (branch: number, workspace_id = DEFAULT_WORKSPACE_ID) =>
		new StartParallelWorkflowChild({
			automation_id: child,
			workspace_id,
			position: 1,
			branch,
			parent: { run_id, ancestors: [parent] },
			delivery: { source: "manual", body: "null" },
		})
	return Effect.gen(function* () {
		const automations = yield* Automation
		const controls = yield* AutomationRunControl
		const branches = yield* StartParallelWorkflowChildDecision
		yield* automations.send(
			new CreateAutomation({
				automation_id: child,
				name: "Check",
				description: null,
				agent_id: "agent_1",
				agent_version: 1,
				environment_id: "env_1",
				text: "Check the report.",
				schedule: null,
			}),
		)
		yield* controls.send(
			new OpenAutomationRunExecution({
				run_id,
				automation_id: parent,
				trigger: "manual",
				deadline: 2000,
			}),
		)
		expect((yield* branches.send(start(1, WorkspaceId.make("ws_separate")))).events).toEqual([])
		const request = branches.send(start(1), { commandId: "first" })
		const [first, repeated] = yield* Effect.all([request, request], { concurrency: "unbounded" })
		expect(first.events).toMatchObject([
			{ _tag: "automation.fired", run: 1 },
			{
				_tag: "automation_run.parallel_child_started",
				activity: "parallel/1/1",
				branch: 1,
				child_run_id: automationRunId(child, 1),
			},
		])
		expect(repeated).toEqual(first)
		expect((yield* branches.send(start(1), { commandId: "duplicate" })).events).toEqual([])
		for (let branch = 2; branch <= MAX_AUTOMATION_PARALLEL_BRANCHES; branch += 1) {
			const recorded = yield* branches.send(start(branch))
			expect(recorded.events).toMatchObject([
				{ _tag: "automation.fired", run: branch },
				{ _tag: "automation_run.parallel_child_started" },
			])
		}
		const firstBranch = yield* Schema.encodeEffect(StartParallelWorkflowChild)(start(1))
		const decodeBranch = Schema.decodeUnknownOption(StartParallelWorkflowChild)
		expect(decodeBranch(firstBranch)._tag).toBe("Some")
		expect(
			decodeBranch({ ...firstBranch, branch: MAX_AUTOMATION_PARALLEL_BRANCHES + 1 })._tag,
		).toBe("None")
		expect((yield* branches.send(start(3), { commandId: "old-branch" })).events).toEqual([])
		const control = yield* controls.get(run_id)
		expect(parallelWorkflowChildren(control.delegation)).toEqual(
			Array.from({ length: MAX_AUTOMATION_PARALLEL_BRANCHES }, (_, index) => {
				const branch = index + 1
				return {
					branch,
					activity: `parallel/1/${branch}`,
					child_run_id: automationRunId(child, branch),
				}
			}),
		)
		expect(control.delegation?.type).toBe("parallel")
		expect((yield* automations.get(child)).runs).toBe(MAX_AUTOMATION_PARALLEL_BRANCHES)
	}).pipe(
		Effect.provide(WorkflowChildAdmission.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})
