import * as Domain from "@alchemy.run/domain"
import { AgentSnapshot as PublicAgentSnapshot } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { decodeAgentTools, decodeMcpServers } from "../Mcp/McpServers.ts"
import { AgentMetadata, AgentModel } from "./AgentTypes.ts"
import { Agent } from "./Agent.aggregate.ts"
import { decodeAgentSkills } from "./AgentSkills.ts"
import { decodeAgentSubagents } from "./AgentSubagents.ts"

export const AgentSnapshot = Schema.Struct({
	...PublicAgentSnapshot.fields,
	model: AgentModel,
	metadata: AgentMetadata,
})
export type AgentSnapshot = typeof AgentSnapshot.Type

export class AgentView extends Domain.View("AgentView", {
	version: 18,
	from: [Agent],
	key: Agent,
	state: Schema.NullOr(AgentSnapshot),
	initial: null,
	evolve: {
		"agent.created": (_state, e, ctx) => ({
			id: ctx.key.id,
			type: "agent" as const,
			version: e.version,
			current_version_id: e.version_id,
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
			updated_at: ctx.at,
			archived_at: null,
		}),
		"agent.updated": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						version: e.version,
						current_version_id: e.version_id,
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
						updated_at: ctx.at,
					},
		"agent.archived": (state, _e, ctx) =>
			state === null || state.archived_at
				? state
				: {
						...state,
						archived_at: ctx.at,
						updated_at: ctx.at,
					},
	},
}) {}
