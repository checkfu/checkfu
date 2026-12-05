import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"
import { NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationFired } from "./RunAutomation.command.ts"
import { AutomationFiringLimit } from "./AutomationFiringLimits.ts"

export class AutomationScheduleFiringOmitted extends Domain.Event(
	"automation.schedule_firing_omitted",
	{
		scheduled_at: PositiveInt,
		limit: AutomationFiringLimit,
		retry_at: Schema.optionalKey(PositiveInt),
	},
) {}

export class FireAutomation extends Domain.Command("FireAutomation", {
	input: {
		automation_id: AutomationId,
		activation: NonNegativeInt,
		scheduled_at: PositiveInt,
		retry_at: Schema.optionalKey(PositiveInt),
	},
	events: [AutomationFired, AutomationScheduleFiringOmitted],
	rejects: [],
}) {}
