import * as Domain from "@alchemy.run/domain"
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
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import {
	AutomationRunDelivery,
	AutomationRunRecoveryQueued,
} from "./AutomationRunDelivery.aggregate.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"
import {
	AutomationFired,
	AutomationFiringLimitReached,
	AutomationReplayDeliveryChanged,
	AutomationRootRecovery,
} from "./RunAutomation.command.ts"

export class AutomationRecoveryUnavailable extends Domain.Rejection(
	"AutomationRecoveryUnavailable",
	{
		automation_id: AutomationId,
	},
) {}

export class AutomationRecoveryAlreadyQueued extends Domain.Rejection(
	"AutomationRecoveryAlreadyQueued",
	{ automation_id: AutomationId },
) {}

export class RecoverFailedAutomationRun extends Domain.Command("RecoverFailedAutomationRun", {
	input: {
		automation_id: AutomationId,
		workspace_id: WorkspaceId,
		recovery: AutomationRootRecovery,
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

export class RecoverFailedAutomationRunDecision extends Domain.Decision(
	RecoverFailedAutomationRun,
	{
		reads: {
			automation: Automation,
			source: AutomationRunControl,
			delivery: AutomationRunDelivery,
		},
		keyOf: ({ automation_id, recovery }) => {
			const source = automationRunId(automation_id, recovery.from)
			return {
				automation: automation_id,
				source,
				delivery: source,
			}
		},
		decide: ({ automation, source, delivery }, command, context) => {
			const { automation_id, workspace_id, recovery, expected_delivery_erasure_revision } = command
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
			if (
				!Boolean.every([
					recovery.from <= state.runs,
					recovery.revision <= state.revision,
					source.state.report === "settled",
					source.state.stop === "finished",
					source.state.step_count === recovery.position,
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
			OnlyTheWorkspaceCanRecoverItsSettledRun: ({ before, command, events }) =>
				events.length === 0 ||
				Boolean.every([
					before.automation.workspace_id === command.workspace_id,
					!before.delivery.sealed,
					before.source.report === "settled",
					before.source.stop === "finished",
					before.source.step_count === command.recovery.position,
					command.expected_delivery_erasure_revision ===
						(before.automation.delivery_erasure_revision ?? 0),
				]),
			AFiringAndItsSourceRecoveryClaimCommitTogether: ({ before, after, command, events }) => {
				if (events.length === 0) {
					return true
				}
				const [firing, claim] = events
				return (
					firing?._tag === "automation.fired" &&
					claim?._tag === "automation_run.recovery_queued" &&
					Boolean.every([
						before.delivery.recovery_run === null,
						firing.recovery?.from === command.recovery.from,
						firing.recovery?.revision === command.recovery.revision,
						firing.recovery?.node === command.recovery.node,
						firing.recovery?.position === command.recovery.position,
						claim.run === firing.run,
						after.delivery.recovery_run === firing.run,
						after.automation.runs === firing.run,
					])
				)
			},
		},
	},
) {}
