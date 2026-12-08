import * as Domain from "@alchemy.run/domain"
import {
	MAX_AUTOMATION_RUN_STEPS,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"

const Steps = PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_RUN_STEPS))

export class WorkflowStepsReserved extends Domain.Event("workflow_step_budget.steps_reserved", {
	steps: Steps,
}) {}

export class ReserveWorkflowSteps extends Domain.Command("ReserveWorkflowSteps", {
	input: { run_id: ResourceId, steps: Steps },
	events: [WorkflowStepsReserved],
}) {}

export class WorkflowStepBudget extends Domain.Aggregate("WorkflowStepBudget", {
	id: ResourceId,
	state: versionedSnapshot({ current: 1, schema: Schema.Struct({ used: NonNegativeInt }) }),
	initial: { used: 0 },
	commands: [ReserveWorkflowSteps],
	keyOf: ({ run_id }) => run_id,
	invariants: {
		AWorkflowDoesNotReserveMoreThanItsStepBudget: ({ used }) => used <= MAX_AUTOMATION_RUN_STEPS,
	},
	transitions: {
		ReservedStepsStayReserved: ({ before, after }) => before.used <= after.used,
	},
	decide: {
		ReserveWorkflowSteps: ({ used }, { steps }) =>
			used + steps <= MAX_AUTOMATION_RUN_STEPS ? [new WorkflowStepsReserved({ steps })] : [],
	},
	evolve: {
		"workflow_step_budget.steps_reserved": ({ used }, { steps }) => ({ used: used + steps }),
	},
}) {}
