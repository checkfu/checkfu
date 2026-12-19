import {
	AgentId,
	AgentVersionId,
	decodeAgentSkills,
	decodeAgentSubagents,
} from "@checkfu/domain/Agent"
import type { AgentVersionSnapshot } from "@checkfu/domain/Agent"
import { decodeAgentTools, decodeMcpServers } from "@checkfu/domain/Mcp"
import { EnvironmentConfig, HandoffTools } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type {
	TenantAgentRecord,
	TenantAgentVersionRecord,
	TenantEnvironmentRecord,
} from "./TenantResourceStore.ts"

const decodeEnvironmentConfig = Schema.decodeUnknownOption(Schema.fromJsonString(EnvironmentConfig))

const decodeStoredHandoffTools = Schema.decodeUnknownOption(Schema.fromJsonString(HandoffTools))

/** The tool names stored in an agent's `handoff_tools` column; none when it does not decode. */
export const decodeHandoffTools = (json: string): ReadonlyArray<string> =>
	Option.getOrElse(decodeStoredHandoffTools(json), () => [])

/** The `handoff_tools` column text for a list of tool names. */
export const encodeHandoffTools = (tools: ReadonlyArray<string>): string =>
	JSON.stringify([...new Set(tools)])

/** The agent's `handoff_tools` answer field, left out when it names none. */
export const handoffToolsField = (json: string) => {
	const tools = decodeHandoffTools(json)
	return tools.length === 0 ? {} : { handoff_tools: tools }
}

/** Parses the JSON `config_json` field of a `TenantEnvironmentRecord` into an `EnvironmentConfig`. */
export const parseTenantEnvironmentConfig = (
	env: TenantEnvironmentRecord | null,
): EnvironmentConfig | null =>
	env === null ? null : Option.getOrNull(decodeEnvironmentConfig(env.config_json))

/** Converts a stored `TenantAgentVersionRecord` into a public `AgentVersionSnapshot`. */
export const tenantAgentVersionToSnapshot = (
	record: TenantAgentVersionRecord,
): AgentVersionSnapshot => ({
	id: AgentVersionId.make(record.version_id),
	agent_id: AgentId.make(record.agent_id),
	type: "agent",
	version: record.version,
	name: record.name,
	harness: record.harness,
	...(record.replies_only ? { replies_only: true as const } : {}),
	model: {
		id: record.model_id,
		provider_credential_id: record.provider_credential_id,
		effort: record.model_effort,
	},
	system: record.has_system ? record.system : null,
	description: record.has_description ? record.description : null,
	mcp_servers: decodeMcpServers(record.mcp_servers),
	tools: decodeAgentTools(record.tools),
	skills: decodeAgentSkills(record.skills),
	subagents: decodeAgentSubagents(record.subagents),
	...(record.requires_action_timeout_seconds === 0
		? {}
		: { requires_action_timeout_seconds: record.requires_action_timeout_seconds }),
	...handoffToolsField(record.handoff_tools),
	metadata: record.metadata_json,
	created_at: DateTime.makeUnsafe(record.created_at),
})

/** Converts the current head `TenantAgentRecord` into an `AgentVersionSnapshot`. */
export const tenantAgentHeadToVersionSnapshot = (
	record: TenantAgentRecord,
): AgentVersionSnapshot => ({
	id: AgentVersionId.make(record.current_version_id),
	agent_id: AgentId.make(record.id),
	type: "agent",
	version: record.version,
	name: record.name,
	harness: record.harness,
	...(record.replies_only ? { replies_only: true as const } : {}),
	model: {
		id: record.model_id,
		provider_credential_id: record.provider_credential_id,
		effort: record.model_effort,
	},
	system: record.has_system ? record.system : null,
	description: record.has_description ? record.description : null,
	mcp_servers: decodeMcpServers(record.mcp_servers),
	tools: decodeAgentTools(record.tools),
	skills: decodeAgentSkills(record.skills),
	subagents: decodeAgentSubagents(record.subagents),
	...(record.requires_action_timeout_seconds === 0
		? {}
		: { requires_action_timeout_seconds: record.requires_action_timeout_seconds }),
	...handoffToolsField(record.handoff_tools),
	metadata: record.metadata_json,
	created_at: DateTime.makeUnsafe(record.updated_at),
})
