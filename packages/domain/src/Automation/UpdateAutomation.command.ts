import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { AgentArchivedError } from "../Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../Agent/AgentNotFound.rejection.ts"
import { EnvironmentArchivedError } from "../Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../Environment/EnvironmentNotFound.rejection.ts"
import {
	AgentVersionNotFound,
	BoundedAgentId,
	BoundedEnvironmentId,
} from "../Session/AdmitSession.command.ts"
import { MessageText } from "../Session/SessionTypes.ts"
import { AutomationGraphUnusable, AutomationScheduleUnusable } from "./AdmitAutomation.command.ts"
import { AutomationId } from "./Automation.id.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import {
	AutomationDescription,
	AutomationName,
	AutomationSchedule,
	AutomationSessionInputsText,
	NonNegativeInt,
	PositiveInt,
	StoredAutomationDefaultId,
} from "./AutomationTypes.ts"
import { AutomationGraphSetting } from "./Graph.ts"
import { PlatformAutomationConfigText } from "./PlatformAutomationTrigger.ts"
import { AutomationPollingSetting } from "./Polling.ts"

// These reserved lookup keys have no generated resource ID.
export const unsetAutomationAgent = BoundedAgentId.make("automation-default-unset")
export const unsetAutomationEnvironment = BoundedEnvironmentId.make("automation-default-unset")

const AutomationConfiguration = {
	name: AutomationName,
	description: Schema.NullOr(AutomationDescription),
	text: Schema.NullOr(MessageText),
	schedule: Schema.NullOr(AutomationSchedule),
	session_inputs: Schema.optionalKey(AutomationSessionInputsText),
	metadata: Schema.optionalKey(Schema.String),
	graph: AutomationGraphSetting,
	platform_triggers: Schema.optionalKey(PlatformAutomationConfigText),
	polling: AutomationPollingSetting,
}

export class AutomationUpdated extends Domain.Event("automation.updated", {
	...AutomationConfiguration,
	agent_version: NonNegativeInt,
	agent_id: StoredAutomationDefaultId,
	environment_id: StoredAutomationDefaultId,
	revision: PositiveInt,
	activation: NonNegativeInt,
	rescheduled: Schema.Boolean,
}) {}

export class AutomationRevisionConflict extends Domain.Rejection(
	"AutomationRevisionConflict",
	{ automation_id: AutomationId, expected_revision: PositiveInt, current_revision: PositiveInt },
	{
		httpApiStatus: 409,
		description: "The automation changed while this update was being made. Send the update again.",
	},
) {}

export class UpdateAutomation extends Domain.Command("UpdateAutomation", {
	input: {
		automation_id: AutomationId,
		expected_revision: PositiveInt,
		...AutomationConfiguration,
		agent_id: BoundedAgentId,
		environment_id: BoundedEnvironmentId,
		content_changed: Schema.Boolean,
		agent_version: Schema.NullOr(PositiveInt),
	},
	events: [AutomationUpdated],
	reply: { revision: PositiveInt },
	rejects: [
		AutomationNotFound,
		AutomationArchivedError,
		AutomationRevisionConflict,
		AutomationScheduleUnusable,
		AutomationGraphUnusable,
		AgentNotFound,
		AgentArchivedError,
		AgentVersionNotFound,
		EnvironmentNotFound,
		EnvironmentArchivedError,
	],
}) {}
