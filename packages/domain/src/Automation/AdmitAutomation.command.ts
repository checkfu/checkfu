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
import { AutomationId } from "./Automation.id.ts"
import { AutomationSlotReserved } from "./AutomationCapacity.aggregate.ts"
import { AutomationCapacityId } from "./AutomationCapacity.id.ts"
import {
	AutomationDescription,
	AutomationName,
	AutomationSchedule,
	AutomationSessionInputsText,
	CronExpression,
	PositiveInt,
	Timezone,
} from "./AutomationTypes.ts"
import { AutomationAlreadyExists, AutomationCreated } from "./CreateAutomation.command.ts"

export class AutomationLimitReached extends Domain.Rejection(
	"AutomationLimitReached",
	{ limit: PositiveInt },
	{
		httpApiStatus: 429,
		description: "The limit of automations is reached. Archive one to create another.",
	},
) {}

export class AutomationScheduleUnusable extends Domain.Rejection(
	"AutomationScheduleUnusable",
	{ expression: CronExpression, timezone: Timezone },
	{
		httpApiStatus: 400,
		description:
			"The schedule must be a cron expression that names a single minute, so it fires at most once per clock hour, on a date that exists, read in an IANA time zone name such as America/New_York.",
	},
) {}

export class AdmitAutomation extends Domain.Command("AdmitAutomation", {
	input: {
		automation_id: AutomationId,
		capacity_id: AutomationCapacityId,
		name: AutomationName,
		description: Schema.NullOr(AutomationDescription),
		agent_id: BoundedAgentId,
		agent_version: Schema.NullOr(PositiveInt),
		environment_id: BoundedEnvironmentId,
		text: MessageText,
		schedule: Schema.NullOr(AutomationSchedule),
		session_inputs: Schema.optionalKey(AutomationSessionInputsText),
		metadata: Schema.optionalKey(Schema.String),
	},
	events: [AutomationCreated, AutomationSlotReserved],
	rejects: [
		AutomationScheduleUnusable,
		AgentNotFound,
		AgentArchivedError,
		AgentVersionNotFound,
		EnvironmentNotFound,
		EnvironmentArchivedError,
		AutomationAlreadyExists,
		AutomationLimitReached,
	],
}) {}
