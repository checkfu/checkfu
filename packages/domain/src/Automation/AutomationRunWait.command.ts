import { AutomationId } from "./Automation.id.ts"
import * as Domain from "@alchemy.run/domain"
import {
	AutomationNodeId,
	AutomationTrigger,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
} from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { nodeVisitKey } from "./WorkflowLoop.ts"

export const AutomationWait = Schema.Struct({
	node: AutomationNodeId,
	kind: Schema.Literals(["delay", "approval", "signal"]),
	message: Schema.NullOr(Schema.String),
	deadline: NonNegativeInt,
	token: Schema.optionalKey(ResourceId),
	visit: Schema.optionalKey(PositiveInt),
})
export const AutomationWaitResolution = Schema.Literals([
	"elapsed",
	"received",
	"approved",
	"declined",
	"timed_out",
	"cancelled",
])
export type AutomationWaitResolution = typeof AutomationWaitResolution.Type

export const automationWaitTimer = (node: string, visit = 1) =>
	`workflow-wait:${nodeVisitKey(node, visit)}`

export class AutomationRunWaitOpened extends Domain.Event("automation_run.wait_opened", {
	automation_id: AutomationId,
	trigger: AutomationTrigger,
	wait: AutomationWait,
}) {}

export class AutomationRunWaitResolved extends Domain.Event("automation_run.wait_resolved", {
	node: AutomationNodeId,
	resolution: AutomationWaitResolution,
	visit: Schema.optionalKey(PositiveInt),
}) {}

export class OpenAutomationRunWait extends Domain.Command("OpenAutomationRunWait", {
	input: {
		run_id: ResourceId,
		automation_id: AutomationId,
		trigger: AutomationTrigger,
		wait: AutomationWait,
		duration: Schema.optionalKey(NonNegativeInt),
	},
	events: [AutomationRunWaitOpened],
	rejects: [],
}) {}

export class ResolveAutomationRunWait extends Domain.Command("ResolveAutomationRunWait", {
	input: {
		run_id: ResourceId,
		node: AutomationNodeId,
		resolution: AutomationWaitResolution,
		at: NonNegativeInt,
		token: Schema.optionalKey(ResourceId),
		visit: Schema.optionalKey(PositiveInt),
	},
	events: [AutomationRunWaitResolved],
	rejects: [],
}) {}
