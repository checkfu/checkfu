import * as Domain from "@alchemy.run/domain"
import { MAX_AUTOMATION_RUN_STEPS, ResourceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import * as DateTime from "effect/DateTime"
import {
	AutomationExecutionStop,
	AutomationRunCancellationRequested,
	AutomationRunExecutionClosed,
	AutomationRunExecutionOpened,
	AutomationRunExecutionQueued,
	AutomationRunStepRecorded,
	CloseAutomationRunExecution,
	OpenAutomationRunExecution,
	QueueAutomationRunExecution,
	RecordAutomationRunStep,
	RecordedAutomationStep,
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

const AutomationRunControlState = Schema.Struct({
	wait: Schema.NullOr(AutomationWait),
	resolution: Schema.NullOr(AutomationWaitResolution),
	execution_deadline: Schema.optionalKey(Schema.Int),
	queued: Schema.optionalKey(Schema.Literal(true)),
	cancellation_requested: Schema.optionalKey(Schema.Literal(true)),
	stop: Schema.optionalKey(AutomationExecutionStop),
	steps: Schema.optionalKey(
		Schema.Array(RecordedAutomationStep).check(Schema.isMaxLength(MAX_AUTOMATION_RUN_STEPS)),
	),
})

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
	],
	keyOf: (command) => command.run_id,
	invariants: {
		ResolutionNamesAnOpenedWait: (state) => state.resolution === null || state.wait !== null,
		ClosedRunsHaveNoActiveWait: (state) => state.stop === undefined || state.wait === null,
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
		AClosedRunRemainsClosed: ({ before, after }) =>
			before.stop === undefined || before.stop === after.stop,
		StepsOnlyAppend: ({ before, after }) =>
			(after.steps?.length ?? 0) >= (before.steps?.length ?? 0),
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
			state.stop === undefined && position === (state.steps?.length ?? 0) + 1
				? [new AutomationRunStepRecorded({ position, step })]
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
		RequestAutomationRunCancellation: (state) =>
			state.stop === undefined && state.cancellation_requested !== true
				? [new AutomationRunCancellationRequested({})]
				: [],
		CloseAutomationRunExecution: (state, cmd) =>
			state.stop !== undefined
				? []
				: [
						new AutomationRunExecutionClosed({
							stop: state.cancellation_requested === true ? "cancelled" : cmd.stop,
						}),
					],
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
		ResolveAutomationRunWait: (state, { node, resolution, at, token, visit }) => {
			const wait = state.wait
			if (
				wait?.node !== node ||
				(wait.visit ?? 1) !== (visit ?? 1) ||
				state.resolution !== null ||
				state.cancellation_requested === true
			) {
				return []
			}
			const resolved = (resolution: AutomationWaitResolution) =>
				new AutomationRunWaitResolved({
					node,
					resolution,
					...(visit === undefined ? {} : { visit }),
				})
			const due = at >= wait.deadline
			if (resolution === "cancelled") {
				return [resolved(resolution)]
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
		"automation_run.step_recorded": (state, { step }) => ({
			...state,
			steps: [...(state.steps ?? []), step],
		}),
		"automation_run.wait_opened": (state, { wait }) => ({ ...state, wait, resolution: null }),
		"automation_run.wait_resolved": (state, { resolution }) => ({ ...state, resolution }),
	},
}) {}
