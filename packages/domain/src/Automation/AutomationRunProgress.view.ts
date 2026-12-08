import * as Domain from "@alchemy.run/domain"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { isInlineWorkflowRunId } from "./Automation.id.ts"
import { AutomationRunControl, parallelWorkflowChildren } from "./AutomationRunControl.aggregate.ts"
import type { WorkflowDelegation } from "./AutomationRunControl.aggregate.ts"
import { AutomationRunStepRecorded, decodeRecordedSteps } from "./AutomationRunLifecycle.command.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"

export class AutomationRunProgress extends Domain.View("AutomationRunProgress", {
	version: 1,
	from: [AutomationRunControl],
	key: AutomationRunControl,
	state: Schema.Struct({ completed: NonNegativeInt }),
	initial: { completed: 0 },
	events: [AutomationRunStepRecorded],
	evolve: {
		"automation_run.step_recorded": (_state, { position }) => ({ completed: position }),
	},
}) {}

export const makeAutomationRunProgressReader = Effect.gen(function* () {
	const progress = yield* AutomationRunProgress
	return Effect.fnUntraced(function* (runId: string, completed: number) {
		if (completed === 0) {
			return []
		}
		const ref = AutomationRunControl.ref(runId)
		yield* progress.waitFor(ref, { completed: { gte: completed } }, { timeout: "10 seconds" })
		const { entries } = yield* progress.list(ref, { order: "asc", take: completed })
		return decodeRecordedSteps(entries.map(({ event }) => event.step))
	})
})

export const inlineWorkflowChildren = (delegation: WorkflowDelegation | undefined) =>
	parallelWorkflowChildren(delegation).flatMap(({ child_run_id }) =>
		isInlineWorkflowRunId(child_run_id) ? [child_run_id] : [],
	)

const recordedBranches = (steps: ReadonlyArray<AutomationRunStep>) =>
	steps.flatMap(({ branch_runs }) => Object.values(branch_runs ?? {}).filter(isInlineWorkflowRunId))

export const makeAutomationRunBranchReader = Effect.gen(function* () {
	const controls = yield* AutomationRunControl
	const readProgress = yield* makeAutomationRunProgressReader
	return Effect.fnUntraced(function* (
		runId: string,
		steps: ReadonlyArray<AutomationRunStep>,
		branchId?: string,
	) {
		const root = yield* controls.get(runId)
		const pending = new Set([
			...recordedBranches(steps),
			...inlineWorkflowChildren(root.delegation),
		])
		const found: Array<{ readonly id: string; readonly steps: ReadonlyArray<AutomationRunStep> }> =
			[]
		for (const id of pending) {
			const state = yield* controls.get(id)
			const steps = yield* readProgress(id, state.step_count ?? 0)
			if (id === branchId) {
				return [{ id, steps }]
			}
			if (branchId === undefined) {
				found.push({ id, steps })
			}
			for (const child of [
				...recordedBranches(steps),
				...inlineWorkflowChildren(state.delegation),
			]) {
				pending.add(child)
			}
		}
		return found
	})
})
