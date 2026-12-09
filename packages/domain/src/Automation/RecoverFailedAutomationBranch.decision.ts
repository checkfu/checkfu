import * as Domain from "@alchemy.run/domain"
import { ResourceId } from "@checkfu/sdk/Schemas"
import * as Boolean from "effect/Boolean"
import * as DateTime from "effect/DateTime"
import { WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import {
	Automation,
	firingLimitReached,
	manualAutomationFired,
	manualRunRefusal,
} from "./Automation.aggregate.ts"
import { AutomationId, automationRunId } from "./Automation.id.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { automationFiringLimit } from "./AutomationFiringLimits.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import {
	AutomationRunDelivery,
	AutomationRunRecoveryQueued,
} from "./AutomationRunDelivery.aggregate.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"
import {
	AutomationRecoveryAlreadyQueued,
	AutomationRecoveryUnavailable,
} from "./RecoverFailedAutomationRun.decision.ts"
import {
	AutomationFired,
	AutomationFiringLimitReached,
	AutomationReplayDeliveryChanged,
} from "./RunAutomation.command.ts"

export class RecoverFailedAutomationBranch extends Domain.Command("RecoverFailedAutomationBranch", {
	input: {
		automation_id: AutomationId,
		workspace_id: WorkspaceId,
		run_id: ResourceId,
		expected_delivery_erasure_revision: NonNegativeInt,
	},
	events: [AutomationFired, AutomationRunRecoveryQueued],
	rejects: [
		AutomationNotFound,
		AutomationArchivedError,
		AutomationRecoveryUnavailable,
		AutomationRecoveryAlreadyQueued,
		AutomationReplayDeliveryChanged,
		AutomationFiringLimitReached,
	],
}) {}

export class RecoverFailedAutomationBranchDecision extends Domain.Decision(
	RecoverFailedAutomationBranch,
	{
		reads: { automation: Automation, delivery: AutomationRunDelivery },
		keyOf: ({ automation_id, run_id }) => ({ automation: automation_id, delivery: run_id }),
		decide: ({ automation, delivery }, command, context) => {
			const { automation_id, workspace_id, run_id, expected_delivery_erasure_revision } = command
			const { state } = automation
			if (state.workspace_id !== workspace_id) {
				return new AutomationNotFound({ automation_id })
			}
			const refusal = manualRunRefusal(state, automation_id)
			if (refusal !== undefined) {
				return refusal
			}
			if (
				delivery.state.sealed ||
				expected_delivery_erasure_revision !== (state.delivery_erasure_revision ?? 0)
			) {
				return new AutomationReplayDeliveryChanged({ automation_id })
			}
			if (delivery.state.recovery_run !== null) {
				return new AutomationRecoveryAlreadyQueued({ automation_id })
			}
			const recovery = delivery.state.prepared_branch
			if (
				recovery === undefined ||
				!Boolean.every([
					run_id === automationRunId(automation_id, recovery.from),
					recovery.from <= state.runs,
					recovery.revision <= state.revision,
				])
			) {
				return new AutomationRecoveryUnavailable({ automation_id })
			}
			const limit = automationFiringLimit(state, DateTime.toEpochMillis(context.now))
			if (limit !== null) {
				return firingLimitReached(state, automation_id, limit)
			}
			const firing = manualAutomationFired(state, automation_id, { recovery })
			return [
				automation.record(firing),
				delivery.record(new AutomationRunRecoveryQueued({ run: firing.run })),
			]
		},
		transitions: {
			OnlyTheWorkspaceCanRecoverItsUnsealedPreparedBranch: ({ before, command, events }) => {
				const recovery = before.delivery.prepared_branch
				return (
					events.length === 0 ||
					(recovery !== undefined &&
						Boolean.every([
							before.automation.workspace_id === command.workspace_id,
							!before.delivery.sealed,
							command.expected_delivery_erasure_revision ===
								(before.automation.delivery_erasure_revision ?? 0),
							command.run_id === automationRunId(command.automation_id, recovery.from),
						]))
				)
			},
			ARecoveryUsesExactlyThePreparedBranch: ({ before, events }) => {
				if (events.length === 0) {
					return true
				}
				const [firing] = events
				const recovery = before.delivery.prepared_branch
				if (firing?._tag !== "automation.fired" || recovery === undefined) {
					return false
				}
				return Boolean.every([
					firing.recovery?.from === recovery.from,
					firing.recovery?.revision === recovery.revision,
					firing.recovery?.node === recovery.node,
					firing.recovery?.position === recovery.position,
					firing.recovery?.branch === recovery.branch,
					firing.recovery?.fork_branch_index === recovery.fork_branch_index,
				])
			},
			TheBranchFiringAndItsSourceRecoveryClaimCommitTogether: ({ before, after, events }) => {
				if (events.length === 0) {
					return true
				}
				const [firing, claim] = events
				return (
					firing?._tag === "automation.fired" &&
					claim?._tag === "automation_run.recovery_queued" &&
					Boolean.every([
						before.delivery.recovery_run === null,
						claim.run === firing.run,
						after.delivery.recovery_run === firing.run,
						after.automation.runs === firing.run,
					])
				)
			},
		},
	},
) {}
