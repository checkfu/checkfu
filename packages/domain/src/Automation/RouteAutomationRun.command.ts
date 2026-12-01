import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { ErrorMessage, ErrorType, ResourceId } from "../Session/SessionTypes.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationTrigger, NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationRunStepsText } from "./Graph.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"

export class AutomationRunRouted extends Domain.Event("automation.run_routed", {
	run: PositiveInt,
	steps: AutomationRunStepsText,
}) {}

export class AutomationRunSkipped extends Domain.Event("automation.run_skipped", {
	run: PositiveInt,
	trigger: AutomationTrigger,
	scheduled_at: Schema.NullOr(NonNegativeInt),
	agent_id: ResourceId,
	agent_version: PositiveInt,
	steps: AutomationRunStepsText,
}) {}

export const AutomationRunVerdict = Schema.Union([
	Schema.TaggedStruct("Agent", {}),
	Schema.TaggedStruct("Ended", {}),
	Schema.TaggedStruct("Failed", {
		error_type: ErrorType,
		message: ErrorMessage,
		unrecoverable: Schema.Boolean,
	}),
])
export type AutomationRunVerdict = typeof AutomationRunVerdict.Type

export class RouteAutomationRun extends Domain.Command("RouteAutomationRun", {
	input: {
		automation_id: AutomationId,
		run: PositiveInt,
		trigger: AutomationTrigger,
		scheduled_at: Schema.NullOr(NonNegativeInt),
		revision: PositiveInt,
		agent_id: ResourceId,
		agent_version: PositiveInt,
		steps: AutomationRunStepsText,
		verdict: AutomationRunVerdict,
	},
	events: [AutomationRunRouted, AutomationRunSkipped, AutomationRunFailed, AutomationPaused],
	rejects: [],
}) {}
