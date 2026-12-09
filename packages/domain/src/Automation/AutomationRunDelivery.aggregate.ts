import * as Domain from "@alchemy.run/domain"
import { ResourceId } from "@checkfu/sdk/Schemas"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as Schema from "effect/Schema"
import { PositiveInt } from "./AutomationTypes.ts"
import { AutomationBranchRecovery } from "./RunAutomation.command.ts"

export class AutomationRunBranchRecoveryPrepared extends Domain.Event(
	"automation_run.branch_recovery_prepared",
	AutomationBranchRecovery.fields,
) {}

export class AutomationRunRecoveryQueued extends Domain.Event("automation_run.recovery_queued", {
	run: PositiveInt,
}) {}

export class AutomationRunDeliverySealed extends Domain.Event(
	"automation_run.delivery_sealed",
	{},
) {}

export class AutomationRunRecoveryChanged extends Domain.Rejection("AutomationRunRecoveryChanged", {
	run_id: ResourceId,
}) {}

export class SealAutomationRunDelivery extends Domain.Command("SealAutomationRunDelivery", {
	input: { run_id: ResourceId, expected_recovery: Schema.NullOr(PositiveInt) },
	events: [AutomationRunDeliverySealed],
	rejects: [AutomationRunRecoveryChanged],
}) {}

export class AutomationRunDelivery extends Domain.Aggregate("AutomationRunDelivery", {
	id: ResourceId,
	state: versionedSnapshot({
		current: 1,
		schema: Schema.Struct({
			recovery_run: Schema.NullOr(PositiveInt),
			sealed: Schema.Boolean,
			prepared_branch: Schema.optionalKey(AutomationBranchRecovery),
		}),
	}),
	initial: { recovery_run: null, sealed: false },
	commands: [SealAutomationRunDelivery],
	events: [AutomationRunRecoveryQueued, AutomationRunBranchRecoveryPrepared],
	keyOf: (command) => command.run_id,
	transitions: {
		AQueuedRecoveryStaysLinked: ({ before, after }) =>
			before.recovery_run === null || after.recovery_run === before.recovery_run,
		APreparedBranchStaysPrepared: ({ before, after }) =>
			before.prepared_branch === undefined || after.prepared_branch === before.prepared_branch,
		SealedRunDeliveryStaysSealed: ({ before, after }) => !before.sealed || after.sealed,
		OnlyAnUnchangedRecoveryAllowsDeliverySealing: ({ before, after, command }) =>
			before.sealed === after.sealed ||
			(command._tag === "SealAutomationRunDelivery" &&
				command.expected_recovery === before.recovery_run),
		OnlyAnUnsealedDeliveryCanGainARecovery: ({ before, after }) =>
			!before.sealed || before.recovery_run === after.recovery_run,
	},
	decide: {
		SealAutomationRunDelivery: (state, { expected_recovery, run_id }) => {
			if (state.recovery_run !== expected_recovery) {
				return new AutomationRunRecoveryChanged({ run_id })
			}
			return state.sealed ? [] : [new AutomationRunDeliverySealed({})]
		},
	},
	evolve: {
		"automation_run.branch_recovery_prepared": (
			state,
			{ from, position, node, revision, branch, fork_branch_index },
		) => ({
			...state,
			prepared_branch: { from, position, node, revision, branch, fork_branch_index },
		}),
		"automation_run.recovery_queued": (state, { run }) => ({ ...state, recovery_run: run }),
		"automation_run.delivery_sealed": (state) => ({ ...state, sealed: true }),
	},
}) {}
