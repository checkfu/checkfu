import * as Domain from "@alchemy.run/domain"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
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
} from "./AutomationTypes.ts"
import { AutomationGraphSetting } from "./Graph.ts"
import { PlatformAutomationConfigText } from "./PlatformAutomationTrigger.ts"
import { AutomationPollingSetting } from "./Polling.ts"

const DefaultAutomationMessage = Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH))

const AutomationConfiguration = {
	name: AutomationName,
	description: Schema.NullOr(AutomationDescription),
	text: Schema.NullOr(DefaultAutomationMessage),
	schedule: Schema.NullOr(AutomationSchedule),
	session_inputs: AutomationSessionInputsText.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
	metadata: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
	graph: AutomationGraphSetting,
	platform_triggers: PlatformAutomationConfigText.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
	polling: AutomationPollingSetting,
}

export class AutomationUpdated extends Domain.Event("automation.updated", {
	...AutomationConfiguration,
	agent_version: NonNegativeInt,
	// An update can retain resource IDs decoded from a stored snapshot.
	agent_id: Schema.String,
	environment_id: Schema.String,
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

export class AutomationDefaultAgentChangeNeedsAdmission extends Domain.Rejection(
	"AutomationDefaultAgentChangeNeedsAdmission",
	{ automation_id: AutomationId },
) {}

export class AutomationDefaultReferencesUnavailable extends Domain.Rejection(
	"AutomationDefaultReferencesUnavailable",
	{
		agent_id: BoundedAgentId,
		agent_version: PositiveInt,
		environment_id: BoundedEnvironmentId,
		agent_found: Schema.Boolean,
		agent_active: Schema.Boolean,
		agent_version_found: Schema.Boolean,
		environment_found: Schema.Boolean,
	},
) {}

const updateFields = {
	automation_id: AutomationId,
	expected_revision: PositiveInt,
	...AutomationConfiguration,
	text: DefaultAutomationMessage,
	content_changed: Schema.Boolean,
}
const updateAgentFields = { agent_id: BoundedAgentId, agent_version: PositiveInt }
const updateEnvironmentFields = { environment_id: BoundedEnvironmentId }
const clearAgent = { clear_agent: Schema.Boolean }
const clearEnvironment = { clear_environment: Schema.Boolean }
const changes = {
	events: [AutomationUpdated],
	reply: { revision: PositiveInt },
} as const
const updateRejects = [
	AutomationNotFound,
	AutomationArchivedError,
	AutomationRevisionConflict,
	AutomationScheduleUnusable,
	AutomationGraphUnusable,
] as const
const agentRejects = [AgentNotFound, AgentArchivedError, AgentVersionNotFound] as const
const environmentRejects = [EnvironmentNotFound, EnvironmentArchivedError] as const

export class UpdateAutomation extends Domain.Command("UpdateAutomation", {
	...changes,
	input: { ...updateFields, ...updateAgentFields, ...updateEnvironmentFields },
	rejects: [...updateRejects, AutomationDefaultReferencesUnavailable],
}) {}

export class UpdateAutomationWithAgent extends Domain.Command("UpdateAutomationWithAgent", {
	...changes,
	input: { ...updateFields, ...updateAgentFields, ...clearEnvironment },
	rejects: [...updateRejects, ...agentRejects],
}) {}

export class UpdateAutomationWithEnvironment extends Domain.Command(
	"UpdateAutomationWithEnvironment",
	{
		...changes,
		input: {
			...updateFields,
			...updateEnvironmentFields,
			agent_id: Schema.String,
			agent_version: NonNegativeInt,
		},
		rejects: [...updateRejects, ...environmentRejects, AutomationDefaultAgentChangeNeedsAdmission],
	},
) {}

export class UpdateAutomationWithoutDefaults extends Domain.Command(
	"UpdateAutomationWithoutDefaults",
	{
		...changes,
		input: { ...updateFields, ...clearAgent, ...clearEnvironment },
		rejects: updateRejects,
	},
) {}
