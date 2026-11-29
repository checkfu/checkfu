import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	AgentDescription,
	AgentHarness,
	NonEmptyString,
	AgentModel,
	AgentName,
	AgentSystem,
} from "./AgentTypes.ts"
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

export const agentEventConfigurationFields = {
	...agentConfigurationFields,
	harness: NonEmptyString.pipe(Schema.withDecodingDefaultKey(Effect.succeed("pi"))),
}
