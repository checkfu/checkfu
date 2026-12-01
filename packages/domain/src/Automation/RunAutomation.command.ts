import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AutomationNodeId } from "@checkfu/sdk/Schemas"
import { SessionId } from "../Session/Session.id.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { AutomationTrigger, NonNegativeInt, PositiveInt } from "./AutomationTypes.ts"
import { AutomationDelivery } from "./Graph.ts"
import { IncomingAutomationEvent } from "./IncomingAutomationEvent.ts"
import { AutomationRevisionConflict } from "./UpdateAutomation.command.ts"

export const AutomationRunReplay = Schema.Struct({
	from: PositiveInt,
	start: AutomationNodeId,
})
export type AutomationRunReplay = typeof AutomationRunReplay.Type

const incomingEvent = {
	incoming_event: Schema.optionalKey(IncomingAutomationEvent),
	delivery: Schema.optionalKey(AutomationDelivery),
	replay: Schema.optionalKey(AutomationRunReplay),
}

export class AutomationFired extends Domain.Event("automation.fired", {
	run: PositiveInt,
	session_id: SessionId,
	trigger: AutomationTrigger,
	scheduled_at: Schema.NullOr(NonNegativeInt),
	...incomingEvent,
}) {}

export class RunAutomation extends Domain.Command("RunAutomation", {
	input: {
		automation_id: AutomationId,
		expected_revision: Schema.optionalKey(PositiveInt),
		...incomingEvent,
	},
	events: [AutomationFired],
	rejects: [AutomationNotFound, AutomationArchivedError, AutomationRevisionConflict],
	reply: {
		run: PositiveInt,
	},
}) {}
