import * as Domain from "@alchemy.run/domain"
import { Agent } from "./Agent.aggregate.ts"
import { AgentVersionId } from "./AgentVersion.id.ts"
import { AgentAlreadyExists, AgentCreated, CreateAgent } from "./CreateAgent.command.ts"

export class CreateAgentDecision extends Domain.Decision(CreateAgent, {
	reads: { agent: Agent },
	keyOf: (cmd) => ({ agent: cmd.agent_id }),
	decide: ({ agent }, cmd) => {
		if (agent.state.status !== "") {
			return new AgentAlreadyExists({ agent_id: agent.id })
		}
		return [
			agent.record(
				new AgentCreated({
					workspace_id: cmd.workspace_id,
					version: 1,
					version_id: cmd.version_id,
					name: cmd.name,
					harness: cmd.harness,
					...(cmd.replies_only === undefined ? {} : { replies_only: cmd.replies_only }),
					model: cmd.model,
					system: cmd.system,
					description: cmd.description,
					mcp_servers: cmd.mcp_servers,
					tools: cmd.tools,
					skills: cmd.skills,
					subagents: cmd.subagents,
					metadata: cmd.metadata,
				}),
			),
		]
	},
	transitions: {
		NewAgentStartsAtVersionOne: ({ before, after, command }) =>
			[
				before.agent.status === "",
				after.agent.status === "active",
				after.agent.version === 1,
				after.agent.current_version_id === command.version_id,
				after.agent.harness === command.harness,
				after.agent.replies_only === command.replies_only,
			].every((ok) => ok),
		NewAgentKeepsItsDeclaredServers: ({ before, after, command }) =>
			before.agent.status !== "" || after.agent.mcp_servers === command.mcp_servers,
		NewAgentKeepsItsMetadata: ({ before, after, command }) =>
			before.agent.status !== "" || after.agent.metadata === command.metadata,
		NewAgentKeepsItsDeclaredTools: ({ before, after, command }) =>
			before.agent.status !== "" || after.agent.tools === command.tools,
		NewAgentKeepsItsDeclaredSkills: ({ before, after, command }) =>
			before.agent.status !== "" || after.agent.skills === command.skills,
	},
	reply: (states) => ({
		version: states.agent.version,
		version_id: AgentVersionId.make(states.agent.current_version_id, { disableChecks: true }),
	}),
}) {}
