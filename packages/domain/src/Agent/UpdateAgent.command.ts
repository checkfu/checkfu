import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { agentConfigurationFields, agentEventConfigurationFields } from "./AgentConfiguration.ts"
import { PositiveInt } from "./AgentTypes.ts"
import { AgentId } from "./Agent.id.ts"
import { AgentArchivedError } from "./AgentArchived.rejection.ts"
import { AgentNotFound } from "./AgentNotFound.rejection.ts"
import { AgentVersionId } from "./AgentVersion.id.ts"

export class AgentUpdated extends Domain.Event("agent.updated", {
	version: PositiveInt,
	version_id: AgentVersionId,
	...agentEventConfigurationFields,
	metadata: StoredResourceMetadata,
}) {}

export class AgentVersionConflict extends Domain.Rejection(
	"AgentVersionConflict",
	{
		agent_id: AgentId,
		expected_version: PositiveInt,
		current_version: PositiveInt,
	},
	{ httpApiStatus: 409, description: "Agent version does not match." },
) {}

export class UpdateAgent extends Domain.Command("UpdateAgent", {
	input: {
		agent_id: AgentId,
		expected_version: PositiveInt,
		next_version_id: AgentVersionId,
		configuration: Schema.Struct({ ...agentConfigurationFields, metadata: Schema.String }),
	},
	events: [AgentUpdated],
	rejects: [AgentNotFound, AgentArchivedError, AgentVersionConflict],
	reply: {
		version: PositiveInt,
		version_id: AgentVersionId,
	},
}) {}
