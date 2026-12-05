import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AutomationId } from "./Automation.id.ts"
import { NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationDelivery } from "./Graph.ts"
import { AutomationPollCursor, AutomationPollingText } from "./Polling.ts"
import { AutomationFired } from "./RunAutomation.command.ts"

const identity = { revision: PositiveInt, activation: NonNegativeInt, scheduled_at: PositiveInt }
const cursor = Schema.NullOr(AutomationPollCursor)
const problem = Schema.NullOr(Schema.String.check(Schema.isMaxLength(512)))

export class AutomationPollRequested extends Domain.Event("automation.poll_requested", {
	...identity,
	next_at: Schema.optionalKey(PositiveInt),
	config: AutomationPollingText,
	cursor,
}) {}

export class AutomationPollSettled extends Domain.Event("automation.poll_settled", {
	...identity,
	cursor,
	problem,
}) {}

export class RequestAutomationPoll extends Domain.Command("RequestAutomationPoll", {
	input: { automation_id: AutomationId, ...identity },
	events: [AutomationPollRequested],
}) {}

export class SettleAutomationPoll extends Domain.Command("SettleAutomationPoll", {
	input: {
		automation_id: AutomationId,
		...identity,
		cursor,
		problem,
		delivery: Schema.optionalKey(AutomationDelivery),
	},
	events: [AutomationPollSettled, AutomationFired],
}) {}
