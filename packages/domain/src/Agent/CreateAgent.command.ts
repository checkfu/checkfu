import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { agentConfigurationFields, agentEventConfigurationFields } from "./AgentConfiguration.ts"
import { PositiveInt } from "./AgentTypes.ts"
import { AgentId } from "./Agent.id.ts"
import { AgentVersionId } from "./AgentVersion.id.ts"

export class AgentCreated extends Domain.Event("agent.created", {
	version: PositiveInt,
	version_id: AgentVersionId,
	...agentEventConfigurationFields,
	metadata: StoredResourceMetadata,
}) {}

export class AgentAlreadyExists extends Domain.Rejection(
	"AgentAlreadyExists",
	{ agent_id: AgentId },
	{ httpApiStatus: 409, description: "An agent with this id already exists." },
) {}

export class CreateAgent extends Domain.Command("CreateAgent", {
	input: {
		agent_id: AgentId,
		version_id: AgentVersionId,
		...agentConfigurationFields,
		metadata: Schema.optionalKey(Schema.String),
	},
	events: [AgentCreated],
	rejects: [AgentAlreadyExists],
	reply: {
		version: PositiveInt,
		version_id: AgentVersionId,
	},
}) {}
