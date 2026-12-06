import * as Schema from "effect/Schema"
import {
	AgentDescription,
	AgentHarness,
	AgentMetadata,
	AgentModel,
	AgentName,
	AgentSystem,
	NonEmptyString,
} from "./AgentTypes.ts"
import { AgentToolsText, McpServersText } from "../Mcp/McpServers.ts"
import { AgentSkillsText } from "./AgentSkills.ts"
import { AgentSubagentsText } from "./AgentSubagents.ts"

export const agentConfigurationFields = {
	name: AgentName,
	harness: AgentHarness,
	replies_only: Schema.optionalKey(Schema.Boolean),
	model: AgentModel,
	system: Schema.NullOr(AgentSystem),
	description: Schema.NullOr(AgentDescription),
	mcp_servers: McpServersText,
	tools: AgentToolsText,
	skills: AgentSkillsText,
	subagents: AgentSubagentsText,
	metadata: AgentMetadata,
}

export const agentEventConfigurationFields = {
	...agentConfigurationFields,
	harness: NonEmptyString,
}
