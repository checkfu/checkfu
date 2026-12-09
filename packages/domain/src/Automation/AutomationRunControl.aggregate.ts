import * as Domain from "@alchemy.run/domain"
import {
	MAX_AUTOMATION_PARALLEL_BRANCHES,
	MAX_AUTOMATION_RUN_STEPS,
	MAX_IDENTIFIER_LENGTH,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import * as DateTime from "effect/DateTime"
import * as Struct from "effect/Struct"
import {
	AutomationDelegation,
	AutomationExecutionStop,
	AutomationRunCancellationRequested,
	AutomationRunChildReleased,
	AutomationRunDelegationStarted,
	AutomationRunExecutionClosed,
	AutomationRunExecutionOpened,
	AutomationRunExecutionQueued,
	AutomationRunParallelChildStarted,
	AutomationRunReport,
	AutomationRunReportRouted,
	AutomationRunReportSettled,
	AutomationRunStepRecorded,
	CloseAutomationRunExecution,
	OpenAutomationRunExecution,
	ParallelWorkflowChild,
	QueueAutomationRunExecution,
	RecordAutomationRunStep,
	RegisterWorkflowAgent,
	ReleaseWorkflowChild,
	RequestAutomationRunCancellation,
} from "./AutomationRunLifecycle.command.ts"
import {
	AutomationRunWaitOpened,
	AutomationRunWaitResolved,
	AutomationWait,
	AutomationWaitResolution,
	OpenAutomationRunWait,
	ResolveAutomationRunWait,
} from "./AutomationRunWait.command.ts"

const EarlierParallelOwner = Schema.Struct({
	activity: Schema.String.check(Schema.isMaxLength(MAX_IDENTIFIER_LENGTH)),
	branch: Schema.Int.check(
		Schema.isGreaterThanOrEqualTo(0),
		Schema.isLessThanOrEqualTo(MAX_AUTOMATION_PARALLEL_BRANCHES),
	),
	child_run_id: Schema.String.check(Schema.isMaxLength(MAX_IDENTIFIER_LENGTH)),
})

const emptyParallelOwner = { activity: "", branch: 0, child_run_id: "" }
const emptyEarlierParallelOwners = [
	emptyParallelOwner,
	emptyParallelOwner,
	emptyParallelOwner,
	emptyParallelOwner,
	emptyParallelOwner,
	emptyParallelOwner,
	emptyParallelOwner,
] as const

const ParallelWorkflowDelegation = Schema.Struct({
	type: Schema.Literal("parallel"),
	latest: ParallelWorkflowChild,
	earlier: Schema.Tuple([
		EarlierParallelOwner,
		EarlierParallelOwner,
		EarlierParallelOwner,
		EarlierParallelOwner,
		EarlierParallelOwner,
		EarlierParallelOwner,
		EarlierParallelOwner,
	]),
})
const WorkflowDelegation = Schema.Union([
	...AutomationDelegation.members,
	ParallelWorkflowDelegation,
])
export type WorkflowDelegation = typeof WorkflowDelegation.Type

export const parallelWorkflowChildren = (delegation: WorkflowDelegation | undefined) =>
	delegation?.type === "parallel"
		? [...delegation.earlier.filter(({ branch }) => branch !== 0), delegation.latest]
		: []

const AutomationRunControlState = Schema.Struct({
	report: Schema.optionalKey(AutomationRunReport),
	wait: Schema.NullOr(AutomationWait),
	resolution: Schema.NullOr(AutomationWaitResolution),
	execution_deadline: Schema.optionalKey(Schema.Int),
	queued: Schema.optionalKey(Schema.Literal(true)),
	cancellation_requested: Schema.optionalKey(Schema.Literal(true)),
	stop: Schema.optionalKey(AutomationExecutionStop),
	delegation: Schema.optionalKey(WorkflowDelegation),
	step_count: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(0),
			Schema.isLessThanOrEqualTo(MAX_AUTOMATION_RUN_STEPS),
		),
	),
})

const canReleaseChild = (state: typeof AutomationRunControlState.Type, child: string) =>
	state.stop === undefined &&
	state.cancellation_requested !== true &&
	state.delegation?.type === "child" &&
	state.delegation.run_id === child

export const executionDeadlineReached = (deadline: number | undefined, now: number): boolean =>
	deadline !== undefined && now >= deadline

export const runCanDelegate = (
	state: typeof AutomationRunControlState.Type,
	position: number,
	now: number,
) =>
	state.stop === undefined &&
	state.cancellation_requested !== true &&
	state.execution_deadline !== undefined &&
	now < state.execution_deadline &&
	position === (state.step_count ?? 0) + 1

export class AutomationRunControl extends Domain.Aggregate("AutomationRunControl", {
	id: ResourceId,
	state: AutomationRunControlState,
	initial: { wait: null, resolution: null },
	commands: [
		OpenAutomationRunWait,
		ResolveAutomationRunWait,
		OpenAutomationRunExecution,
		QueueAutomationRunExecution,
		RequestAutomationRunCancellation,
		CloseAutomationRunExecution,
		RecordAutomationRunStep,
		RegisterWorkflowAgent,
		ReleaseWorkflowChild,
	],
	events: [
		AutomationRunReportRouted,
		AutomationRunReportSettled,
		AutomationRunParallelChildStarted,
	],
	keyOf: (command) => command.run_id,
	invariants: {
		ResolutionNamesAnOpenedWait: (state) => state.resolution === null || state.wait !== null,
		ClosedRunsHaveNoActiveWait: (state) => state.stop === undefined || state.wait === null,
		AcceptedCancellationClosesAsCancelled: (state) =>
			state.cancellation_requested !== true ||
			state.stop === undefined ||
			state.stop === "cancelled",
	},
	transitions: {
		OnlyAnOpenWaitCanBeResolved: ({ before, events }) =>
			events.every(
				(event) =>
					event._tag !== "automation_run.wait_resolved" ||
					[
						before.wait !== null,
						before.wait?.node === event.node,
						(before.wait?.visit ?? 1) === (event.visit ?? 1),
						before.resolution === null,
					].every((ok) => ok),
			),
		AnOpenWaitCannotBeReplaced: ({ before, after }) =>
			before.wait === null ||
			before.resolution !== null ||
			after.stop !== undefined ||
			[
				before.wait.node === after.wait?.node,
				(before.wait.visit ?? 1) === (after.wait?.visit ?? 1),
			].every((same) => same),
		ASettledReportStaysSettled: ({ before, after }) =>
			before.report !== "settled" || after.report === "settled",
		AClosedRunRemainsClosed: ({ before, after }) =>
			before.stop === undefined || before.stop === after.stop,
		AcceptedCancellationRemainsRequested: ({ before, after }) =>
			before.cancellation_requested !== true || after.cancellation_requested === true,
		StepsOnlyAppend: ({ before, after }) =>
			(after.step_count ?? 0) === (before.step_count ?? 0) ||
			(after.step_count ?? 0) === (before.step_count ?? 0) + 1,
		ClosedRunsKeepTheirRecordedStepCount: ({ before, after }) =>
			before.stop === undefined || before.step_count === after.step_count,
		ClosedRunsKeepTheirDelegation: ({ before, after }) =>
			before.stop === undefined || before.delegation === after.delegation,
		AChildReleaseMatchesTheActiveDelegation: ({ before, events }) =>
			events.every(
				(event) =>
					event._tag !== "automation_run.child_released" ||
					canReleaseChild(before, event.child_run_id),
			),
	},
	decide: {
		QueueAutomationRunExecution: (state, command) =>
			state.queued === true || state.stop !== undefined || state.execution_deadline !== undefined
				? []
				: [
						new AutomationRunExecutionQueued({
							automation_id: command.automation_id,
							trigger: command.trigger,
						}),
					],
		RecordAutomationRunStep: (state, { position, step }) =>
			state.stop === undefined &&
			state.cancellation_requested !== true &&
			state.execution_deadline !== undefined &&
			position === (state.step_count ?? 0) + 1
				? [new AutomationRunStepRecorded({ position, step })]
				: [],
		RegisterWorkflowAgent: (state, { position, session_id }, ctx) =>
			state.delegation === undefined &&
			runCanDelegate(state, position, DateTime.toEpochMillis(ctx.now))
				? [
						new AutomationRunDelegationStarted({
							position,
							delegation: { type: "agent", session_id, turn: 1 },
						}),
					]
				: [],
		ReleaseWorkflowChild: (state, { child_run_id }) =>
			canReleaseChild(state, child_run_id)
				? [new AutomationRunChildReleased({ child_run_id })]
				: [],
		OpenAutomationRunExecution: (state, cmd) =>
			state.execution_deadline !== undefined || state.stop !== undefined
				? []
				: [
						new AutomationRunExecutionOpened({
							automation_id: cmd.automation_id,
							trigger: cmd.trigger,
							deadline: cmd.deadline,
						}),
					],
		RequestAutomationRunCancellation: (state, _command, ctx) =>
			state.stop === undefined &&
			state.cancellation_requested !== true &&
			!executionDeadlineReached(state.execution_deadline, DateTime.toEpochMillis(ctx.now))
				? [new AutomationRunCancellationRequested({})]
				: [],
		CloseAutomationRunExecution: (state, cmd, ctx) => {
			if (state.stop !== undefined) {
				return []
			}
			const stop =
				state.cancellation_requested === true
					? "cancelled"
					: executionDeadlineReached(state.execution_deadline, DateTime.toEpochMillis(ctx.now))
						? "timed_out"
						: cmd.stop
			return [new AutomationRunExecutionClosed({ stop })]
		},
		OpenAutomationRunWait: (state, command, ctx) => {
			if (state.stop !== undefined || state.cancellation_requested === true) {
				return []
			}
			if (
				state.wait !== null &&
				(state.resolution === null ||
					(state.wait.node === command.wait.node &&
						(state.wait.visit ?? 1) === (command.wait.visit ?? 1)))
			) {
				return []
			}
			return [
				new AutomationRunWaitOpened({
					automation_id: command.automation_id,
					trigger: command.trigger,
					wait:
						command.duration === undefined
							? command.wait
							: {
									...command.wait,
									deadline: DateTime.toEpochMillis(ctx.now) + command.duration,
								},
				}),
			]
		},
		ResolveAutomationRunWait: (state, { node, resolution, at, token, visit }, ctx) => {
			const wait = state.wait
			const now = DateTime.toEpochMillis(ctx.now)
			if (
				wait?.node !== node ||
				(wait.visit ?? 1) !== (visit ?? 1) ||
				state.resolution !== null ||
				state.cancellation_requested === true ||
				executionDeadlineReached(state.execution_deadline, now)
			) {
				return []
			}
			const resolved = (resolution: AutomationWaitResolution) =>
				new AutomationRunWaitResolved({
					node,
					resolution,
					...(visit === undefined ? {} : { visit }),
				})
			const due = at >= wait.deadline || now >= wait.deadline
			if (resolution === "cancelled") {
				return due ? [] : [resolved(resolution)]
			}
			if (wait.kind === "delay") {
				return resolution === "elapsed" ? [resolved(resolution)] : []
			}
			if (wait.kind === "signal") {
				if (resolution === "timed_out") {
					return [resolved(resolution)]
				}
				return resolution === "received" && token !== undefined && wait.token === token && !due
					? [resolved(resolution)]
					: []
			}
			if (due || resolution === "timed_out") {
				return [resolved("timed_out")]
			}
			return resolution === "approved" || resolution === "declined" ? [resolved(resolution)] : []
		},
	},
	evolve: {
		"automation_run.execution_queued": (state) => ({ ...state, queued: true as const }),
		"automation_run.execution_opened": (state, { deadline }) => ({
			...state,
			execution_deadline: deadline,
		}),
		"automation_run.cancellation_requested": (state) => ({
			...state,
			cancellation_requested: true as const,
		}),
		"automation_run.execution_closed": (state, { stop }) => ({
			...state,
			stop,
			wait: null,
			resolution: null,
		}),
		"automation_run.step_recorded": (state, { position }) => ({
			...Struct.omit(state, ["delegation"]),
			step_count: position,
		}),
		"automation_run.delegation_started": (state, { delegation }) => ({ ...state, delegation }),
		"automation_run.parallel_child_started": (state, { activity, branch, child_run_id }) => {
			const previous = state.delegation
			return {
				...state,
				delegation: {
					type: "parallel" as const,
					latest: { activity, branch, child_run_id },
					earlier:
						previous?.type !== "parallel"
							? emptyEarlierParallelOwners
							: ([
									previous.earlier[1],
									previous.earlier[2],
									previous.earlier[3],
									previous.earlier[4],
									previous.earlier[5],
									previous.earlier[6],
									previous.latest,
								] as const),
				},
			}
		},
		"automation_run.child_released": (state) => Struct.omit(state, ["delegation"]),
		"automation_run.wait_opened": (state, { wait }) => ({ ...state, wait, resolution: null }),
		"automation_run.wait_resolved": (state, { resolution }) => ({ ...state, resolution }),
		"automation_run.report_routed": (state) => ({ ...state, report: "routed" as const }),
		"automation_run.report_settled": (state) => ({ ...state, report: "settled" as const }),
	},
}) {}
