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

export const agentConfigurationFields = {
	name: AgentName,
	harness: AgentHarness,
	model: AgentModel,
	system: Schema.NullOr(AgentSystem),
	description: Schema.NullOr(AgentDescription),
	mcp_servers: McpServersText,
	tools: AgentToolsText,
	metadata: AgentMetadata,
}

export const agentEventConfigurationFields = {
	...agentConfigurationFields,
	harness: NonEmptyString,
}
