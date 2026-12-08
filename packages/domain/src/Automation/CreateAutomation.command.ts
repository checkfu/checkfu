import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { SessionId } from "../Session/Session.id.ts"
import { MessageText, ResourceId } from "../Session/SessionTypes.ts"
import { StoredWorkspaceId, WorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { AutomationCapacityId } from "./AutomationCapacity.id.ts"
import { AutomationId } from "./Automation.id.ts"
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

export const AutomationCreationFields = {
	name: AutomationName,
	description: Schema.NullOr(AutomationDescription),
	agent_id: ResourceId,
	agent_version: PositiveInt,
	environment_id: ResourceId,
	text: MessageText,
	schedule: Schema.NullOr(AutomationSchedule),
	session_inputs: Schema.optionalKey(AutomationSessionInputsText),
	metadata: Schema.optionalKey(Schema.String),
	graph: AutomationGraphSetting,
	platform_triggers: Schema.optionalKey(PlatformAutomationConfigText),
	polling: AutomationPollingSetting,
}

const storedDefaultFields = {
	agent_id: StoredAutomationDefaultId,
	agent_version: NonNegativeInt,
	environment_id: StoredAutomationDefaultId,
	text: Schema.NullOr(MessageText),
}

export class AutomationCreated extends Domain.Event("automation.created", {
	workspace_id: StoredWorkspaceId,
	capacity_id: Schema.optionalKey(AutomationCapacityId),
	creator_session_id: Schema.optionalKey(SessionId),
	awaiting_session_receipt: Schema.optionalKey(Schema.Boolean),
	...AutomationCreationFields,
	...storedDefaultFields,
	metadata: StoredResourceMetadata,
}) {}

export class AutomationAlreadyExists extends Domain.Rejection(
	"AutomationAlreadyExists",
	{ automation_id: AutomationId },
	{ httpApiStatus: 409, description: "An automation with this id already exists." },
) {}

export class CreateAutomation extends Domain.Command("CreateAutomation", {
	input: {
		automation_id: AutomationId,
		workspace_id: Schema.optionalKey(WorkspaceId),
		...AutomationCreationFields,
	},
	events: [AutomationCreated],
	rejects: [AutomationAlreadyExists],
}) {}
