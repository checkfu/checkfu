import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"
import { NonNegativeInt, PauseReason } from "./AutomationTypes.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"

export class SuspendAutomation extends Domain.Command("SuspendAutomation", {
	input: {
		automation_id: AutomationId,
		reason: PauseReason,
		expected_activation: Schema.optionalKey(NonNegativeInt),
	},
	events: [AutomationPaused],
	rejects: [],
}) {}
