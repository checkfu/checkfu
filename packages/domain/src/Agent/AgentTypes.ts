import {
	AgentGitIdentity,
	AgentDescription,
	AgentHarness,
	AgentMemoryStores,
	AgentName,
	AgentSystem,
	MAX_AGENT_DESCRIPTION_LENGTH,
	MAX_AGENT_NAME_LENGTH,
	MAX_AGENT_SYSTEM_LENGTH,
	ModelFallbacks,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AgentTools, McpServers } from "../Mcp/McpServers.ts"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"
import { AgentId } from "./Agent.id.ts"
import { AgentSkills } from "./AgentSkills.ts"
import { AgentSubagents } from "./AgentSubagents.ts"
import { AgentVersionId } from "./AgentVersion.id.ts"

export const AgentMetadata = Schema.String.pipe(
	Schema.withConstructorDefault(Effect.succeed(EMPTY_RESOURCE_METADATA)),
)

export const AgentModel = Schema.Struct({
	id: NonEmptyString,
	provider_credential_id: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed(""))),
	effort: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
	fallbacks: Schema.optionalKey(ModelFallbacks),
})
export type AgentModel = typeof AgentModel.Type

export const AgentVersionLookupId = Schema.String.check(Schema.isMinLength(1)).pipe(
	Schema.brand("AgentVersionLookupId"),
)
export type AgentVersionLookupId = typeof AgentVersionLookupId.Type

export const agentVersionLookupKey = (agentId: string, version: number): AgentVersionLookupId =>
	AgentVersionLookupId.make(`${agentId}@${version}`)

export const AgentVersionSnapshot = Schema.Struct({
	id: AgentVersionId,
	agent_id: AgentId,
	type: Schema.Literal("agent"),
	version: PositiveInt,
	name: AgentName,
	harness: NonEmptyString,
	replies_only: Schema.optionalKey(Schema.Boolean),
	model: AgentModel,
	system: Schema.NullOr(AgentSystem),
	description: Schema.NullOr(AgentDescription),
	mcp_servers: McpServers,
	tools: AgentTools,
	skills: AgentSkills,
	subagents: Schema.NullOr(AgentSubagents),
	requires_action_timeout_seconds: Schema.optionalKey(PositiveInt),
	git_identity: Schema.optionalKey(AgentGitIdentity),
	default_model_spend_limit_micro_usd: Schema.optionalKey(NonNegativeInt),
	memory_stores: Schema.optionalKey(AgentMemoryStores),
	turn_timeout_seconds: Schema.optionalKey(PositiveInt),
	stream_idle_timeout_seconds: Schema.optionalKey(PositiveInt),
	max_identical_tool_calls: Schema.optionalKey(PositiveInt),
	max_tool_calls_per_turn: Schema.optionalKey(PositiveInt),
	handoff_tools: Schema.optionalKey(Schema.Array(Schema.String)),
	metadata: AgentMetadata,
	created_at: Schema.DateTimeUtc,
})
export type AgentVersionSnapshot = typeof AgentVersionSnapshot.Type

export {
	AgentDescription,
	AgentHarness,
	AgentName,
	AgentSystem,
	MAX_AGENT_DESCRIPTION_LENGTH,
	MAX_AGENT_NAME_LENGTH,
	MAX_AGENT_SYSTEM_LENGTH,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
}
