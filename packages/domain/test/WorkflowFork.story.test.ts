import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { MAX_AUTOMATION_RUN_STEPS } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { AutomationId } from "../src/Automation/Automation.id.ts"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"
import {
	OpenAutomationRunExecution,
	RequestAutomationRunCancellation,
} from "../src/Automation/AutomationRunLifecycle.command.ts"
import {
	AutomationSessionCursors,
	SettleAutomationSessionCursors,
	StageAutomationSessionCursor,
	sessionCursorPositions,
} from "../src/Automation/AutomationSessionCursors.aggregate.ts"
import {
	ClaimAutomationSessionCursors,
	ClaimAutomationSessionCursorsDecision,
} from "../src/Automation/ClaimAutomationSessionCursors.decision.ts"
import {
	ReserveInlineWorkflowBranch,
	ReserveInlineWorkflowBranchDecision,
} from "../src/Automation/WorkflowDelegation.decisions.ts"
import {
	CancelWorkflowFork,
	JoinWorkflowFork,
	OpenWorkflowFork,
	WorkflowFork,
} from "../src/Automation/WorkflowFork.aggregate.ts"
import { WorkflowForkBranch } from "../src/Automation/WorkflowForkBranch.aggregate.ts"
import {
	ReserveWorkflowSteps,
	WorkflowStepBudget,
} from "../src/Automation/WorkflowStepBudget.aggregate.ts"
import {
	SettleWorkflowForkBranch,
	SettleWorkflowForkBranchDecision,
	workflowForkBranchId,
} from "../src/Automation/SettleWorkflowForkBranch.decision.ts"

class WorkflowForks extends Domain.Model("WorkflowForks", {
	aggregates: [
		AutomationRunControl,
		AutomationSessionCursors,
		WorkflowFork,
		WorkflowForkBranch,
		WorkflowStepBudget,
	],
	decisions: [
		ClaimAutomationSessionCursorsDecision,
		ReserveInlineWorkflowBranchDecision,
		SettleWorkflowForkBranchDecision,
	],
}) {}

const makeForks = () => {
	const platform = InMemory.make({ manual: true })
	return WorkflowForks.layer(Layer.empty).pipe(Layer.provide(platform.layer))
}

const settle = (fork_id: string, branch: number, exit: "out" | "error" = "out") =>
	new SettleWorkflowForkBranch({
		fork_id,
		branch_id: workflowForkBranchId(fork_id, branch),
		branch,
		exit,
	})

it.effect("reserves each branch for the current parent step and fences a cancelled parent", () =>
	Effect.gen(function* () {
		const runs = yield* AutomationRunControl
		const reserve = yield* ReserveInlineWorkflowBranchDecision
		const run_id = "arun_auto_fork_1"
		const input = { run_id, position: 1, branch: 1, branch_run_id: "wfbranch_first" }
		const branch = new ReserveInlineWorkflowBranch(input)
		expect((yield* reserve.send(branch)).events).toEqual([])
		yield* runs.send(
			new OpenAutomationRunExecution({
				run_id,
				automation_id: AutomationId.make("auto_fork"),
				trigger: "manual",
				deadline: 2_000_000_000_000,
			}),
		)
		const wrongPosition = new ReserveInlineWorkflowBranch({ ...input, position: 2 })
		expect((yield* reserve.send(wrongPosition)).events).toEqual([])
		const reserved = yield* reserve.send(branch)
		expect(reserved.events).toMatchObject([
			{ _tag: "automation_run.parallel_child_started", branch: 1, child_run_id: "wfbranch_first" },
		])
		expect((yield* reserve.send(branch)).events).toEqual([])
		yield* runs.send(new RequestAutomationRunCancellation({ run_id }))
		const second = new ReserveInlineWorkflowBranch({
			...input,
			branch: 2,
			branch_run_id: "wfbranch_second",
		})
		expect((yield* reserve.send(second)).events).toEqual([])
	}).pipe(Effect.provide(makeForks())),
)

it.effect("joins only after every declared branch has settled once", () =>
	Effect.gen(function* () {
		const forks = yield* WorkflowFork
		const receipts = yield* SettleWorkflowForkBranchDecision
		const fork_id = "run/fork/1"
		yield* forks.send(new OpenWorkflowFork({ fork_id, expected: 2 }))
		expect((yield* forks.send(new JoinWorkflowFork({ fork_id }))).events).toEqual([])
		expect((yield* receipts.send(settle(fork_id, 3))).events).toEqual([])
		const foreignReceipt = new SettleWorkflowForkBranch({
			fork_id,
			branch_id: workflowForkBranchId("another-run/fork/1", 1),
			branch: 1,
			exit: "out",
		})
		expect((yield* receipts.send(foreignReceipt)).events).toEqual([])

		const [first, replay] = yield* Effect.all(
			[receipts.send(settle(fork_id, 1)), receipts.send(settle(fork_id, 1))],
			{ concurrency: "unbounded" },
		)
		expect([...first.events, ...replay.events].map(({ _tag }) => _tag).sort()).toEqual([
			"workflow_fork.branch_recorded",
			"workflow_fork_branch.settled",
		])
		expect((yield* forks.send(new JoinWorkflowFork({ fork_id }))).events).toEqual([])

		yield* receipts.send(settle(fork_id, 2, "error"))
		const join = yield* forks.send(new JoinWorkflowFork({ fork_id }))
		expect(join.events.map(({ _tag }) => _tag)).toEqual(["workflow_fork.joined"])
		expect(yield* forks.get(fork_id)).toMatchObject({ phase: "joined", remaining: 0 })
		expect((yield* forks.send(new JoinWorkflowFork({ fork_id }))).events).toEqual([])
		expect((yield* receipts.send(settle(fork_id, 2))).events).toEqual([])
	}).pipe(Effect.provide(makeForks())),
)

it.effect("cancels a fork even when no branch has yet reported", () =>
	Effect.gen(function* () {
		const forks = yield* WorkflowFork
		const receipts = yield* SettleWorkflowForkBranchDecision
		const fork_id = "run/fork/2"
		yield* forks.send(new CancelWorkflowFork({ fork_id }))
		expect((yield* forks.send(new OpenWorkflowFork({ fork_id, expected: 2 }))).events).toEqual([])
		expect((yield* receipts.send(settle(fork_id, 1))).events).toEqual([])
		expect((yield* forks.send(new JoinWorkflowFork({ fork_id }))).events).toEqual([])
		expect(yield* forks.get(fork_id)).toMatchObject({ phase: "cancelled", remaining: 0 })
	}).pipe(Effect.provide(makeForks())),
)

it.effect("concurrent branches share one step budget across replay", () =>
	Effect.gen(function* () {
		const budgets = yield* WorkflowStepBudget
		const run_id = "arun_auto_fork_budget_1"
		const prefix = new ReserveWorkflowSteps({ run_id, steps: MAX_AUTOMATION_RUN_STEPS - 1 })
		yield* budgets.send(prefix, { commandId: "prefix" })
		yield* budgets.send(prefix, { commandId: "prefix" })
		expect((yield* budgets.get(run_id)).used).toBe(MAX_AUTOMATION_RUN_STEPS - 1)
		const final = new ReserveWorkflowSteps({ run_id, steps: 1 })
		const reservations = yield* Effect.all(
			[budgets.send(final, { commandId: "left" }), budgets.send(final, { commandId: "right" })],
			{ concurrency: "unbounded" },
		)
		expect(reservations.flatMap(({ events }) => events)).toHaveLength(1)
		expect((yield* budgets.get(run_id)).used).toBe(MAX_AUTOMATION_RUN_STEPS)
	}).pipe(Effect.provide(makeForks())),
)

it.effect("keeps both Session cursor updates when sibling branches finish together", () =>
	Effect.gen(function* () {
		const runs = yield* AutomationRunControl
		const claim = yield* ClaimAutomationSessionCursorsDecision
		const cursors = yield* AutomationSessionCursors
		const automation_id = AutomationId.make("auto_fork_cursors")
		const run_id = "arun_auto_fork_cursors_1"
		yield* runs.send(
			new OpenAutomationRunExecution({
				run_id,
				automation_id,
				trigger: "manual",
				deadline: 2_000_000_000_000,
			}),
		)
		yield* claim.send(new ClaimAutomationSessionCursors({ run_id, automation_id }))
		const left = new StageAutomationSessionCursor({
			automation_id,
			run_id,
			cursor: "inventory",
			position: { after: "first", pending: [] },
		})
		const right = new StageAutomationSessionCursor({
			automation_id,
			run_id,
			cursor: "shipping",
			position: { after: "second", pending: [] },
		})
		yield* Effect.all([cursors.send(left), cursors.send(right)], { concurrency: "unbounded" })
		yield* cursors.send(
			new SettleAutomationSessionCursors({ automation_id, run_id, advance: true }),
		)
		expect(sessionCursorPositions((yield* cursors.get(automation_id)).committed)).toEqual({
			inventory: { after: "first", pending: [] },
			shipping: { after: "second", pending: [] },
		})
	}).pipe(Effect.provide(makeForks())),
)
