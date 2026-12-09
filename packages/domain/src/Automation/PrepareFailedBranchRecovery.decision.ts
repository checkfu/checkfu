import * as Domain from "@alchemy.run/domain"
import { ResourceId } from "@checkfu/sdk/Schemas"
import * as Boolean from "effect/Boolean"
import { WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationId, automationRunId } from "./Automation.id.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import {
	AutomationRunDelivery,
	AutomationRunBranchRecoveryPrepared,
} from "./AutomationRunDelivery.aggregate.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"
import { AutomationRecoveryUnavailable } from "./RecoverFailedAutomationRun.decision.ts"
import { AutomationBranchRecovery } from "./RunAutomation.command.ts"
import { workflowForkBranchId, workflowForkId } from "./SettleWorkflowForkBranch.decision.ts"
import { WorkflowForkBranch } from "./WorkflowForkBranch.aggregate.ts"

const sameBranchRecovery = (
	left: typeof AutomationBranchRecovery.Type,
	right: typeof AutomationBranchRecovery.Type,
) =>
	Boolean.every([
		left.from === right.from,
		left.node === right.node,
		left.position === right.position,
		left.revision === right.revision,
		left.branch === right.branch,
		left.fork_branch_index === right.fork_branch_index,
	])

export class PrepareFailedBranchRecovery extends Domain.Command("PrepareFailedBranchRecovery", {
	input: {
		automation_id: AutomationId,
		workspace_id: WorkspaceId,
		run_id: ResourceId,
		branch_id: ResourceId,
		recovery: AutomationBranchRecovery,
		expected_delivery_erasure_revision: NonNegativeInt,
	},
	events: [AutomationRunBranchRecoveryPrepared],
	rejects: [AutomationNotFound, AutomationRecoveryUnavailable],
}) {}

export class PrepareFailedBranchRecoveryDecision extends Domain.Decision(
	PrepareFailedBranchRecovery,
	{
		reads: {
			automation: Automation,
			source: AutomationRunControl,
			delivery: AutomationRunDelivery,
			branch: WorkflowForkBranch,
		},
		keyOf: ({ automation_id, run_id, branch_id }) => ({
			automation: automation_id,
			source: run_id,
			delivery: run_id,
			branch: branch_id,
		}),
		decide: ({ automation, source, delivery, branch }, command) => {
			const {
				automation_id,
				workspace_id,
				run_id,
				branch_id,
				recovery,
				expected_delivery_erasure_revision,
			} = command
			if (automation.state.workspace_id !== workspace_id) {
				return new AutomationNotFound({ automation_id })
			}
			if (
				!Boolean.every([
					run_id === automationRunId(automation_id, recovery.from),
					branch_id ===
						workflowForkBranchId(
							workflowForkId(run_id, recovery.position),
							recovery.fork_branch_index,
						),
					!delivery.state.sealed,
					expected_delivery_erasure_revision === (automation.state.delivery_erasure_revision ?? 0),
					source.state.report === "settled",
					source.state.stop === "finished",
					source.state.step_count === recovery.position,
					branch.state.exit === "error",
				])
			) {
				return new AutomationRecoveryUnavailable({ automation_id })
			}
			const prepared = delivery.state.prepared_branch
			if (prepared !== undefined) {
				return sameBranchRecovery(prepared, recovery)
					? []
					: new AutomationRecoveryUnavailable({ automation_id })
			}
			if (delivery.state.recovery_run !== null) {
				return new AutomationRecoveryUnavailable({ automation_id })
			}
			return [delivery.record(new AutomationRunBranchRecoveryPrepared(recovery))]
		},
		transitions: {
			OnlyAnUnsealedOwnedDeliveryCanPrepareItsFailedBranch: ({ before, command, events }) =>
				events.length === 0 ||
				Boolean.every([
					before.automation.workspace_id === command.workspace_id,
					command.run_id === automationRunId(command.automation_id, command.recovery.from),
					command.branch_id ===
						workflowForkBranchId(
							workflowForkId(command.run_id, command.recovery.position),
							command.recovery.fork_branch_index,
						),
					!before.delivery.sealed,
					command.expected_delivery_erasure_revision ===
						(before.automation.delivery_erasure_revision ?? 0),
					before.source.report === "settled",
					before.source.stop === "finished",
					before.source.step_count === command.recovery.position,
					before.branch.exit === "error",
					before.delivery.recovery_run === null,
					before.delivery.prepared_branch === undefined,
				]),
			ThePreparationRecordsTheSelectedReceipt: ({ after, command, events }) => {
				const prepared = after.delivery.prepared_branch
				return (
					events.length === 0 ||
					(prepared !== undefined && sameBranchRecovery(prepared, command.recovery))
				)
			},
		},
	},
) {}
