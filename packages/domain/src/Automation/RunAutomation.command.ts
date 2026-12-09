import * as Domain from "@alchemy.run/domain"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { AutomationNodeId, ResourceId } from "@checkfu/sdk/Schemas"
import { SessionId } from "../Session/Session.id.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationStepPosition, ParallelBranchIndex } from "./AutomationRunLifecycle.command.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { AutomationTrigger, NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationDelivery } from "./Graph.ts"
import { IncomingAutomationEvent } from "./IncomingAutomationEvent.ts"
import { AutomationRevisionConflict } from "./UpdateAutomation.command.ts"
import { AutomationRunParent } from "./WorkflowChild.ts"
import { AutomationFiringLimit } from "./AutomationFiringLimits.ts"
import { PlatformAutomationOrigin } from "./PlatformAutomationTrigger.ts"

export class AutomationFiringLimitReached extends Domain.Rejection("AutomationFiringLimitReached", {
	automation_id: AutomationId,
	limit: AutomationFiringLimit,
	retry_at: Schema.optionalKey(PositiveInt),
}) {}

export class AutomationPlatformTriggerInactive extends Domain.Rejection(
	"AutomationPlatformTriggerInactive",
	{ automation_id: AutomationId },
) {}

export class AutomationReplayStartInvalid extends Domain.Rejection("AutomationReplayStartInvalid", {
	automation_id: AutomationId,
}) {}

export class AutomationReplayDeliveryChanged extends Domain.Rejection(
	"AutomationReplayDeliveryChanged",
	{ automation_id: AutomationId },
) {}

export const AutomationRunReplay = Schema.Struct({
	from: PositiveInt,
	start: AutomationNodeId,
})
export type AutomationRunReplay = typeof AutomationRunReplay.Type

const AutomationBranchRecoverySource = Schema.Struct({
	branch_id: ResourceId,
	node: AutomationNodeId,
	position: AutomationStepPosition,
})
const branchRecoveryJson = Schema.fromJsonString(AutomationBranchRecoverySource)
export const encodeAutomationBranchRecovery = Schema.encodeSync(branchRecoveryJson)
const decodeBranchRecovery = Schema.decodeOption(branchRecoveryJson)
export const decodeAutomationBranchRecovery = (value: string | undefined) =>
	value === undefined ? undefined : Option.getOrUndefined(decodeBranchRecovery(value))

export const AutomationRootRecovery = Schema.Struct({
	from: PositiveInt,
	position: AutomationStepPosition,
	node: AutomationNodeId,
	revision: PositiveInt,
})

export const AutomationBranchRecovery = Schema.Struct({
	...AutomationRootRecovery.fields,
	branch: Schema.String.check(Schema.isMaxLength(256)),
	fork_branch_index: ParallelBranchIndex,
})

export const AutomationRunRecovery = Schema.Struct({
	...AutomationRootRecovery.fields,
	branch: Schema.optionalKey(AutomationBranchRecovery.fields.branch),
	fork_branch_index: Schema.optionalKey(ParallelBranchIndex),
})

const triggerInput = {
	incoming_event: Schema.optionalKey(IncomingAutomationEvent),
	delivery: Schema.optionalKey(AutomationDelivery),
}

export class AutomationFired extends Domain.Event("automation.fired", {
	run: PositiveInt,
	session_id: SessionId,
	trigger: AutomationTrigger,
	scheduled_at: Schema.NullOr(NonNegativeInt),
	delivery_erased: Schema.optionalKey(Schema.Literal(true)),
	stateful_scripts: Schema.optionalKey(Schema.Literal(true)),
	stored_outputs: Schema.optionalKey(Schema.Literal(true)),
	workflow_metering: Schema.optionalKey(Schema.Literal(true)),
	...triggerInput,
	replay: Schema.optionalKey(AutomationRunReplay),
	recovery: Schema.optionalKey(AutomationRunRecovery),
	parent: Schema.optionalKey(AutomationRunParent),
	platform_origin: Schema.optionalKey(PlatformAutomationOrigin),
}) {}

export class RunAutomation extends Domain.Command("RunAutomation", {
	input: { automation_id: AutomationId, ...triggerInput },
	events: [AutomationFired],
	rejects: [AutomationNotFound, AutomationArchivedError, AutomationFiringLimitReached],
	reply: { run: PositiveInt },
}) {}

export class ReplayAutomationRun extends Domain.Command("ReplayAutomationRun", {
	input: {
		automation_id: AutomationId,
		expected_revision: PositiveInt,
		expected_delivery_erasure_revision: NonNegativeInt,
		replay: Schema.NullOr(AutomationRunReplay),
		...triggerInput,
	},
	events: [AutomationFired],
	rejects: [
		AutomationNotFound,
		AutomationArchivedError,
		AutomationRevisionConflict,
		AutomationFiringLimitReached,
		AutomationReplayStartInvalid,
		AutomationReplayDeliveryChanged,
	],
	reply: {
		run: PositiveInt,
	},
}) {}

export class FirePlatformAutomation extends Domain.Command("FirePlatformAutomation", {
	input: {
		automation_id: AutomationId,
		expected_revision: PositiveInt,
		delivery: AutomationDelivery,
		platform_origin: PlatformAutomationOrigin,
	},
	events: [AutomationFired],
	rejects: [
		AutomationPlatformTriggerInactive,
		AutomationRevisionConflict,
		AutomationFiringLimitReached,
	],
}) {}
