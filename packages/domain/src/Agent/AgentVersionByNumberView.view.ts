import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import {
	AgentDescription,
	NonEmptyString,
	AgentMetadata,
	AgentModel,
	AgentName,
	AgentSystem,
	PositiveInt,
} from "./AgentTypes.ts"
import { AgentTools, McpServers, decodeAgentTools, decodeMcpServers } from "../Mcp/McpServers.ts"
import { Agent } from "./Agent.aggregate.ts"
import type { AgentState } from "./Agent.aggregate.ts"
import { AgentSkills, decodeAgentSkills } from "./AgentSkills.ts"
import { AgentSubagents, decodeAgentSubagents } from "./AgentSubagents.ts"
import { AgentId } from "./Agent.id.ts"
import { AgentVersionId } from "./AgentVersion.id.ts"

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
	metadata: AgentMetadata,
	created_at: Schema.DateTimeUtc,
})
export type AgentVersionSnapshot = typeof AgentVersionSnapshot.Type

export const agentVersionSnapshotFromState = (
	id: AgentId,
	state: AgentState,
): AgentVersionSnapshot | null =>
	state.status === "" || state.version === 0 || state.created_at === 0
		? null
		: {
				id: AgentVersionId.make(state.current_version_id),
				agent_id: id,
				type: "agent" as const,
				version: state.version,
				name: state.name,
				harness: state.harness,
				...(state.replies_only === undefined ? {} : { replies_only: state.replies_only }),
				model: {
					id: state.model_id,
					provider_credential_id: state.provider_credential_id,
					effort: state.model_effort,
				},
				system: state.has_system ? state.system : null,
				description: state.has_description ? state.description : null,
				mcp_servers: decodeMcpServers(state.mcp_servers),
				tools: decodeAgentTools(state.tools),
				skills: decodeAgentSkills(state.skills),
				subagents: decodeAgentSubagents(state.subagents),
				metadata: state.metadata,
				created_at: DateTime.makeUnsafe(state.updated_at),
			}

export class AgentVersionByNumberView extends Domain.View("AgentVersionByNumberView", {
	version: 20,
	from: [Agent],
	key: AgentVersionLookupId,
	keyOf: {
		"agent.created": ({ event, source }) => agentVersionLookupKey(source.id, event.version),
		"agent.updated": ({ event, source }) => agentVersionLookupKey(source.id, event.version),
		"agent.archived": () => undefined,
	},
	state: Schema.NullOr(AgentVersionSnapshot),
	initial: null,
	evolve: {
		"agent.created": (state, e, ctx) =>
			state ?? {
				id: e.version_id,
				agent_id: ctx.source.id,
				type: "agent" as const,
				version: e.version,
				name: e.name,
				harness: e.harness,
				...(e.replies_only === undefined ? {} : { replies_only: e.replies_only }),
				model: e.model,
				system: e.system,
				description: e.description,
				mcp_servers: decodeMcpServers(e.mcp_servers),
				tools: decodeAgentTools(e.tools),
				skills: decodeAgentSkills(e.skills),
				subagents: decodeAgentSubagents(e.subagents),
				metadata: e.metadata,
				created_at: ctx.at,
			},
		"agent.updated": (state, e, ctx) =>
			state ?? {
				id: e.version_id,
				agent_id: ctx.source.id,
				type: "agent" as const,
				version: e.version,
				name: e.name,
				harness: e.harness,
				...(e.replies_only === undefined ? {} : { replies_only: e.replies_only }),
				model: e.model,
				system: e.system,
				description: e.description,
				mcp_servers: decodeMcpServers(e.mcp_servers),
				tools: decodeAgentTools(e.tools),
				skills: decodeAgentSkills(e.skills),
				subagents: decodeAgentSubagents(e.subagents),
				metadata: e.metadata,
				created_at: ctx.at,
			},
		"agent.archived": (state) => state,
	},
}) {}
