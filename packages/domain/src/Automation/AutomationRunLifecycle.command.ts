import { AutomationId } from "./Automation.id.ts"
import { SessionId } from "../Session/Session.id.ts"
import * as Domain from "@alchemy.run/domain"
import {
	AutomationRunStep,
	AutomationTrigger,
	MAX_AUTOMATION_PARALLEL_BRANCHES,
	MAX_AUTOMATION_RUN_STEPS,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import * as Option from "effect/Option"

export const AutomationExecutionStop = Schema.Literals(["finished", "cancelled", "timed_out"])

export const AutomationDelegation = Schema.Union([
	Schema.Struct({ type: Schema.Literal("agent"), session_id: SessionId, turn: PositiveInt }),
	Schema.Struct({ type: Schema.Literal("child"), run_id: ResourceId }),
])
export type AutomationDelegation = typeof AutomationDelegation.Type

export const AutomationStepPosition = PositiveInt.check(
	Schema.isLessThanOrEqualTo(MAX_AUTOMATION_RUN_STEPS),
)

export class AutomationRunDelegationStarted extends Domain.Event(
	"automation_run.delegation_started",
	{
		position: AutomationStepPosition,
		delegation: AutomationDelegation,
	},
) {}

export const ParallelBranchIndex = PositiveInt.check(
	Schema.isLessThanOrEqualTo(MAX_AUTOMATION_PARALLEL_BRANCHES),
)

export const ParallelWorkflowChild = Schema.Struct({
	activity: ResourceId,
	branch: ParallelBranchIndex,
	child_run_id: ResourceId,
})
export type ParallelWorkflowChild = typeof ParallelWorkflowChild.Type

export const parallelChildActivity = (position: number, branch: number) =>
	`parallel/${position}/${branch}`

export class AutomationRunParallelChildStarted extends Domain.Event(
	"automation_run.parallel_child_started",
	{
		position: AutomationStepPosition,
		...ParallelWorkflowChild.fields,
	},
) {}

export class RegisterWorkflowAgent extends Domain.Command("RegisterWorkflowAgent", {
	input: { run_id: ResourceId, position: AutomationStepPosition, session_id: SessionId },
	events: [AutomationRunDelegationStarted],
}) {}

export class AutomationRunChildReleased extends Domain.Event("automation_run.child_released", {
	child_run_id: ResourceId,
}) {}

export class ReleaseWorkflowChild extends Domain.Command("ReleaseWorkflowChild", {
	input: { run_id: ResourceId, child_run_id: ResourceId },
	events: [AutomationRunChildReleased],
	rejects: [],
}) {}

const runFields = { automation_id: AutomationId, trigger: AutomationTrigger } as const

export const AutomationRunReport = Schema.Literals(["routed", "settled"])

export class AutomationRunReportRouted extends Domain.Event("automation_run.report_routed", {}) {}

export class AutomationRunReportSettled extends Domain.Event("automation_run.report_settled", {}) {}

export class AutomationRunExecutionQueued extends Domain.Event(
	"automation_run.execution_queued",
	runFields,
) {}

export class QueueAutomationRunExecution extends Domain.Command("QueueAutomationRunExecution", {
	input: { run_id: ResourceId, ...runFields },
	events: [AutomationRunExecutionQueued],
	rejects: [],
}) {}

export class AutomationRunExecutionOpened extends Domain.Event("automation_run.execution_opened", {
	...runFields,
	deadline: NonNegativeInt,
}) {}

export class AutomationRunCancellationRequested extends Domain.Event(
	"automation_run.cancellation_requested",
	{},
) {}

export class AutomationRunExecutionClosed extends Domain.Event("automation_run.execution_closed", {
	stop: AutomationExecutionStop,
}) {}

export const RecordedAutomationStep = Schema.String.check(Schema.isMaxLength(100_000))
const stepJson = Schema.fromJsonString(AutomationRunStep)
export const encodeRecordedStep = Schema.encodeSync(stepJson)
export const decodeRecordedStep = Schema.decodeOption(stepJson)

export const decodeRecordedSteps = (steps: ReadonlyArray<string> | undefined) =>
	(steps ?? []).flatMap((step) => {
		const decoded = decodeRecordedStep(step)
		return Option.isSome(decoded) ? [decoded.value] : []
	})

const stepFields = {
	position: AutomationStepPosition,
	step: RecordedAutomationStep,
} as const

export class AutomationRunStepRecorded extends Domain.Event(
	"automation_run.step_recorded",
	stepFields,
) {}

export class RecordAutomationRunStep extends Domain.Command("RecordAutomationRunStep", {
	input: { run_id: ResourceId, ...stepFields },
	events: [AutomationRunStepRecorded],
	rejects: [],
}) {}

export class OpenAutomationRunExecution extends Domain.Command("OpenAutomationRunExecution", {
	input: { run_id: ResourceId, ...runFields, deadline: NonNegativeInt },
	events: [AutomationRunExecutionOpened],
	rejects: [],
}) {}

export class RequestAutomationRunCancellation extends Domain.Command(
	"RequestAutomationRunCancellation",
	{
		input: { run_id: ResourceId },
		events: [AutomationRunCancellationRequested],
		rejects: [],
	},
) {}

export class CloseAutomationRunExecution extends Domain.Command("CloseAutomationRunExecution", {
	input: { run_id: ResourceId, stop: AutomationExecutionStop },
	events: [AutomationRunExecutionClosed],
	rejects: [],
}) {}
