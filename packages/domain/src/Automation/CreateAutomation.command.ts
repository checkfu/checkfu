import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { MessageText, ResourceId } from "../Session/SessionTypes.ts"
import { AutomationCapacityId } from "./AutomationCapacity.id.ts"
import { AutomationId } from "./Automation.id.ts"
import {
	AutomationDescription,
	AutomationName,
	AutomationSchedule,
	AutomationSessionInputsText,
	PositiveInt,
} from "./AutomationTypes.ts"
import { AutomationGraphText } from "./Graph.ts"
import { PlatformAutomationConfigText } from "./PlatformAutomationTrigger.ts"
import { AutomationPollingText } from "./Polling.ts"

export class AutomationCreated extends Domain.Event("automation.created", {
	capacity_id: Schema.optionalKey(AutomationCapacityId),
	name: AutomationName,
	description: Schema.NullOr(AutomationDescription),
	agent_id: ResourceId,
	agent_version: PositiveInt,
	environment_id: ResourceId,
	text: MessageText,
	schedule: Schema.NullOr(AutomationSchedule),
	session_inputs: Schema.optionalKey(AutomationSessionInputsText),
	graph: Schema.optionalKey(AutomationGraphText),
	platform_triggers: Schema.optionalKey(PlatformAutomationConfigText),
	polling: Schema.optionalKey(AutomationPollingText),
}) {}

export class AutomationAlreadyExists extends Domain.Rejection(
	"AutomationAlreadyExists",
	{ automation_id: AutomationId },
	{ httpApiStatus: 409, description: "An automation with this id already exists." },
) {}

export class CreateAutomation extends Domain.Command("CreateAutomation", {
	input: {
		automation_id: AutomationId,
		name: AutomationName,
		description: Schema.NullOr(AutomationDescription),
		agent_id: ResourceId,
		agent_version: PositiveInt,
		environment_id: ResourceId,
		text: MessageText,
		schedule: Schema.NullOr(AutomationSchedule),
		session_inputs: Schema.optionalKey(AutomationSessionInputsText),
		graph: Schema.optionalKey(AutomationGraphText),
		platform_triggers: Schema.optionalKey(PlatformAutomationConfigText),
		polling: Schema.optionalKey(AutomationPollingText),
	},
	events: [AutomationCreated],
	rejects: [AutomationAlreadyExists],
}) {}
