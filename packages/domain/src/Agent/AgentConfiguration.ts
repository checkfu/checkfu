import * as Schema from "effect/Schema"
import { AgentDescription, AgentHarness, AgentModel, AgentName, AgentSystem } from "./AgentTypes.ts"
import { AgentToolsText, McpServersText } from "../Mcp/McpServers.ts"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"

export const agentConfigurationFields = {
	name: AgentName,
	harness: AgentHarness,
	model: AgentModel,
	system: Schema.NullOr(AgentSystem),
	description: Schema.NullOr(AgentDescription),
	mcp_servers: McpServersText,
	tools: AgentToolsText,
	metadata: StoredResourceMetadata,
}
