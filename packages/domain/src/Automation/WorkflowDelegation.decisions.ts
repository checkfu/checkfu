import { SessionId } from "../Session/Session.id.ts"
import * as Domain from "@alchemy.run/domain"
import { MAX_AUTOMATION_CRITERIA_ATTEMPTS, PositiveInt, ResourceId } from "@checkfu/sdk/Schemas"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import * as Boolean from "effect/Boolean"
import { Session, startTurn } from "../Session/Session.aggregate.ts"
import {
	SessionStatusRunning,
	UserMessage,
	messageContent,
} from "../Session/SendUserMessage.command.ts"
import { MessageText } from "../Session/SessionTypes.ts"
import type { AutomationState } from "./Automation.aggregate.ts"
import { Automation, manualAutomationFired } from "./Automation.aggregate.ts"
import { hasAutomationFiringCapacity } from "./AutomationFiringLimits.ts"
import { AutomationId, automationRunId } from "./Automation.id.ts"
import { AutomationRunControl, runCanDelegate } from "./AutomationRunControl.aggregate.ts"
import type { WorkflowDelegation } from "./AutomationRunControl.aggregate.ts"
import {
	AutomationRunDelegationStarted,
	AutomationRunParallelChildStarted,
	AutomationStepPosition,
	ParallelBranchIndex,
	parallelChildActivity,
} from "./AutomationRunLifecycle.command.ts"
import { AutomationDelivery } from "./Graph.ts"
import { PlatformAutomationOrigin } from "./PlatformAutomationTrigger.ts"
import { AutomationFired } from "./RunAutomation.command.ts"
import { AutomationRunParent } from "./WorkflowChild.ts"

const childFields = {
	automation_id: AutomationId,
	workspace_id: Schema.optionalKey(WorkspaceId),
	parent: AutomationRunParent,
	position: AutomationStepPosition,
	delivery: AutomationDelivery,
	platform_origin: Schema.optionalKey(PlatformAutomationOrigin),
}

export class StartWorkflowChild extends Domain.Command("StartWorkflowChild", {
	input: childFields,
	events: [AutomationFired, AutomationRunDelegationStarted],
}) {}

const childCanFire = (
	automation: AutomationState,
	workspace: WorkspaceId | undefined,
	now: number,
) =>
	Boolean.every([
		automation.status !== "",
		automation.status !== "archived",
		!(automation.awaiting_session_receipt ?? false),
		Boolean.some([workspace === undefined, automation.workspace_id === workspace]),
		hasAutomationFiringCapacity(automation, now),
	])

export class StartWorkflowChildDecision extends Domain.Decision(StartWorkflowChild, {
	reads: { automation: Automation, run: AutomationRunControl },
	keyOf: (command) => ({ automation: command.automation_id, run: command.parent.run_id }),
	decide: (
		{ automation, run },
		{ _tag, automation_id, workspace_id, position, ...details },
		ctx,
	) => {
		const now = DateTime.toEpochMillis(ctx.now)
		if (
			run.state.delegation !== undefined ||
			!runCanDelegate(run.state, position, now) ||
			!childCanFire(automation.state, workspace_id, now)
		) {
			return []
		}
		const firing = manualAutomationFired(automation.state, automation_id, details)
		return [
			automation.record(firing),
			run.record(
				new AutomationRunDelegationStarted({
					position,
					delegation: { type: "child", run_id: automationRunId(automation.id, firing.run) },
				}),
			),
		]
	},
	transitions: {
		AChildStartsOnlyAtAnOpenParentStep: ({ before, command, events }) =>
			events.length === 0 ||
			Boolean.every([
				before.run.stop === undefined,
				before.run.cancellation_requested !== true,
				before.run.execution_deadline !== undefined,
				before.run.delegation === undefined,
				command.position === (before.run.step_count ?? 0) + 1,
			]),
		AChildFiringRecordsItsOwnerInTheSameDecision: ({ before, after, command, events }) =>
			events.length === 0 ||
			Boolean.every([
				after.automation.runs === before.automation.runs + 1,
				after.run.delegation?.type === "child",
				after.run.delegation?.type === "child" &&
					after.run.delegation.run_id ===
						automationRunId(command.automation_id, after.automation.runs),
				events.some(
					(event) =>
						event._tag === "automation.fired" && event.parent?.run_id === command.parent.run_id,
				),
			]),
	},
}) {}

export class StartParallelWorkflowChild extends Domain.Command("StartParallelWorkflowChild", {
	input: {
		...childFields,
		workspace_id: WorkspaceId,
		parent: AutomationRunParent.mapFields(({ activity: _activity, ...fields }) => fields),
		branch: ParallelBranchIndex,
	},
	events: [AutomationFired, AutomationRunParallelChildStarted],
}) {}

const branchIsAvailable = (delegation: WorkflowDelegation | undefined, branch: number) =>
	delegation === undefined ||
	(delegation.type === "parallel" &&
		Boolean.every([delegation.earlier[0].branch === 0, branch > delegation.latest.branch]))

export class ReserveInlineWorkflowBranch extends Domain.Command("ReserveInlineWorkflowBranch", {
	input: {
		run_id: ResourceId,
		position: AutomationStepPosition,
		branch: ParallelBranchIndex,
		branch_run_id: ResourceId,
	},
	events: [AutomationRunParallelChildStarted],
}) {}

export class ReserveInlineWorkflowBranchDecision extends Domain.Decision(
	ReserveInlineWorkflowBranch,
	{
		reads: { run: AutomationRunControl },
		keyOf: ({ run_id }) => ({ run: run_id }),
		decide: ({ run }, command, ctx) =>
			Boolean.every([
				runCanDelegate(run.state, command.position, DateTime.toEpochMillis(ctx.now)),
				branchIsAvailable(run.state.delegation, command.branch),
			])
				? [
						run.record(
							new AutomationRunParallelChildStarted({
								position: command.position,
								branch: command.branch,
								activity: parallelChildActivity(command.position, command.branch),
								child_run_id: command.branch_run_id,
							}),
						),
					]
				: [],
		transitions: {
			AnInlineBranchOwnsOnlyAnAvailableSlotOfAnActiveStep: ({ before, command, events }) =>
				events.length === 0 ||
				Boolean.every([
					before.run.stop === undefined,
					before.run.cancellation_requested !== true,
					before.run.execution_deadline !== undefined,
					command.position === (before.run.step_count ?? 0) + 1,
					branchIsAvailable(before.run.delegation, command.branch),
				]),
			AnInlineBranchReservationRecordsItsExecution: ({ after, command, events }) =>
				events.length === 0 ||
				(after.run.delegation?.type === "parallel" &&
					after.run.delegation.latest.branch === command.branch &&
					after.run.delegation.latest.child_run_id === command.branch_run_id),
		},
	},
) {}

export class StartParallelWorkflowChildDecision extends Domain.Decision(
	StartParallelWorkflowChild,
	{
		reads: { automation: Automation, run: AutomationRunControl },
		keyOf: (command) => ({ automation: command.automation_id, run: command.parent.run_id }),
		decide: (
			{ automation, run },
			{ _tag, automation_id, workspace_id, position, branch, parent, ...details },
			ctx,
		) => {
			const now = DateTime.toEpochMillis(ctx.now)
			if (
				!Boolean.every([
					runCanDelegate(run.state, position, now),
					branchIsAvailable(run.state.delegation, branch),
					childCanFire(automation.state, workspace_id, now),
				])
			) {
				return []
			}
			const activity = parallelChildActivity(position, branch)
			const firing = manualAutomationFired(automation.state, automation_id, {
				...details,
				parent: { ...parent, activity },
			})
			return [
				automation.record(firing),
				run.record(
					new AutomationRunParallelChildStarted({
						position,
						branch,
						activity,
						child_run_id: automationRunId(automation.id, firing.run),
					}),
				),
			]
		},
		transitions: {
			AParallelChildStartsOnlyInAnAvailableBranch: ({ before, command, events }) =>
				events.length === 0 ||
				Boolean.every([
					before.run.stop === undefined,
					before.run.cancellation_requested !== true,
					before.run.execution_deadline !== undefined,
					command.position === (before.run.step_count ?? 0) + 1,
					branchIsAvailable(before.run.delegation, command.branch),
				]),
			AParallelChildFiringRecordsItsOwnerInTheSameDecision: ({
				before,
				after,
				command,
				events,
			}) => {
				if (events.length === 0) {
					return true
				}
				const delegation = after.run.delegation
				if (delegation?.type !== "parallel") {
					return false
				}
				const owner = delegation.latest
				return Boolean.every([
					before.automation.workspace_id === command.workspace_id,
					after.automation.runs === before.automation.runs + 1,
					owner.branch === command.branch,
					owner.child_run_id === automationRunId(command.automation_id, after.automation.runs),
					events.some(
						(event) =>
							event._tag === "automation.fired" &&
							event.parent?.run_id === command.parent.run_id &&
							event.parent.activity === owner.activity,
					),
				])
			},
		},
	},
) {}

export class StartWorkflowAgentRevision extends Domain.Command("StartWorkflowAgentRevision", {
	input: {
		run_id: ResourceId,
		position: AutomationStepPosition,
		session_id: SessionId,
		previous_turn: PositiveInt.check(Schema.isLessThan(MAX_AUTOMATION_CRITERIA_ATTEMPTS)),
		message: MessageText,
	},
	events: [UserMessage, SessionStatusRunning, AutomationRunDelegationStarted],
}) {}

export class StartWorkflowAgentRevisionDecision extends Domain.Decision(
	StartWorkflowAgentRevision,
	{
		// The run stream commits the new turn before the Session can publish its completion.
		reads: { run: AutomationRunControl, session: Session },
		keyOf: (command) => ({ run: command.run_id, session: command.session_id }),
		decide: ({ run, session }, { position, previous_turn, message }, ctx) => {
			const current = run.state.delegation
			if (
				current?.type !== "agent" ||
				current.session_id !== session.id ||
				current.turn !== previous_turn ||
				session.state._tag !== "Idle" ||
				session.state.turn !== previous_turn ||
				(session.state.initial_messages_remaining ?? 0) > 0 ||
				!runCanDelegate(run.state, position, DateTime.toEpochMillis(ctx.now))
			) {
				return []
			}
			const started = startTurn(session.state)
			return [
				session.record(new UserMessage({ content: messageContent(message) })),
				session.record(started),
				run.record(
					new AutomationRunDelegationStarted({
						position,
						delegation: { type: "agent", session_id: session.id, turn: started.turn },
					}),
				),
			]
		},
		transitions: {
			ARevisionStartsOnlyTheNextOwnedTurn: ({ before, after, command, events }) =>
				events.length === 0 ||
				Boolean.every([
					before.run.stop === undefined,
					before.run.cancellation_requested !== true,
					before.run.delegation?.type === "agent" &&
						before.run.delegation.session_id === command.session_id &&
						before.run.delegation.turn === command.previous_turn,
					before.session._tag === "Idle" && before.session.turn === command.previous_turn,
					after.session._tag === "Running" && after.session.turn === command.previous_turn + 1,
					after.run.delegation?.type === "agent" &&
						after.run.delegation.session_id === command.session_id &&
						after.run.delegation.turn === command.previous_turn + 1,
				]),
		},
	},
) {}
