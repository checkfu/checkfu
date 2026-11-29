import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	AgentDescription,
	AgentHarness,
	AgentHarnessName,
	AgentModel,
	AgentName,
	AgentSystem,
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
}

export const agentEventConfigurationFields = {
	...agentConfigurationFields,
	harness: AgentHarnessName.pipe(Schema.withDecodingDefaultKey(Effect.succeed("pi"))),
}
