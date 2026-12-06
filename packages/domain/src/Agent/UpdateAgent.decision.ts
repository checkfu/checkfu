import * as Domain from "@alchemy.run/domain"
import { Agent } from "./Agent.aggregate.ts"
import { AgentArchivedError } from "./AgentArchived.rejection.ts"
import { AgentNotFound } from "./AgentNotFound.rejection.ts"
import { AgentVersionId } from "./AgentVersion.id.ts"
import { AgentUpdated, AgentVersionConflict, UpdateAgent } from "./UpdateAgent.command.ts"

export class UpdateAgentDecision extends Domain.Decision(UpdateAgent, {
	reads: { agent: Agent },
	keyOf: (cmd) => ({ agent: cmd.agent_id }),
	decide: ({ agent }, cmd) => {
		const head = agent.state
		if (head.status === "") {
			return new AgentNotFound({ agent_id: agent.id })
		}
		if (head.status !== "active") {
			return new AgentArchivedError({ agent_id: agent.id })
		}
		if (cmd.expected_version !== head.version) {
			return new AgentVersionConflict({
				agent_id: agent.id,
				expected_version: cmd.expected_version,
				current_version: head.version,
			})
		}
		const configuration = cmd.configuration
		const repliesOnly = configuration.replies_only ?? head.replies_only
		if (
			[
				configuration.name === head.name,
				configuration.harness === head.harness,
				(repliesOnly === true) === (head.replies_only === true),
				configuration.model.id === head.model_id,
				configuration.model.provider_credential_id === head.provider_credential_id,
				configuration.model.effort === head.model_effort,
				configuration.system === (head.has_system ? head.system : null),
				configuration.description === (head.has_description ? head.description : null),
				configuration.mcp_servers === head.mcp_servers,
				configuration.tools === head.tools,
				configuration.skills === head.skills,
				configuration.subagents === head.subagents,
				configuration.metadata === head.metadata,
			].every((same) => same)
		) {
			return []
		}
		return [
			agent.record(
				new AgentUpdated({
					version: head.version + 1,
					version_id: cmd.next_version_id,
					...configuration,
					...(repliesOnly === undefined ? {} : { replies_only: repliesOnly }),
				}),
			),
		]
	},
	transitions: {
		AnExpectedVersionIsTheHeadVersion: ({ before, command }) =>
			before.agent.version === command.expected_version,
		ChangeMintsNextVersionOrNoOps: ({ before, after, command }) => {
			const config = command.configuration
			const unchanged = [
				config.name === before.agent.name,
				config.harness === before.agent.harness,
				((config.replies_only ?? before.agent.replies_only) === true) ===
					(before.agent.replies_only === true),
				config.model.id === before.agent.model_id,
				config.model.provider_credential_id === before.agent.provider_credential_id,
				config.model.effort === before.agent.model_effort,
				config.system === (before.agent.has_system ? before.agent.system : null),
				config.description === (before.agent.has_description ? before.agent.description : null),
				config.mcp_servers === before.agent.mcp_servers,
				config.tools === before.agent.tools,
				config.skills === before.agent.skills,
				config.subagents === before.agent.subagents,
				config.metadata === before.agent.metadata,
			].every((same) => same)
			return [
				before.agent.status === "active",
				after.agent.status === "active",
				[
					[
						unchanged,
						after.agent.version === before.agent.version,
						after.agent.current_version_id === before.agent.current_version_id,
					].every((ok) => ok),
					[
						!unchanged,
						after.agent.version === before.agent.version + 1,
						after.agent.current_version_id === command.next_version_id,
						after.agent.name === config.name,
						after.agent.harness === config.harness,
						after.agent.replies_only === (config.replies_only ?? before.agent.replies_only),
						after.agent.model_id === config.model.id,
						after.agent.provider_credential_id === config.model.provider_credential_id,
						after.agent.model_effort === config.model.effort,
						after.agent.has_system === (config.system !== null),
						after.agent.system === (config.system ?? ""),
						after.agent.has_description === (config.description !== null),
						after.agent.description === (config.description ?? ""),
						after.agent.mcp_servers === config.mcp_servers,
						after.agent.tools === config.tools,
						after.agent.skills === config.skills,
						after.agent.subagents === config.subagents,
						after.agent.metadata === config.metadata,
					].every((ok) => ok),
				].some((ok) => ok),
			].every((ok) => ok)
		},
		UnchangedConfigMintsNothing: ({ before, after, command }) => {
			const config = command.configuration
			return [
				before.agent.status !== "active",
				config.name !== before.agent.name,
				config.harness !== before.agent.harness,
				((config.replies_only ?? before.agent.replies_only) === true) !==
					(before.agent.replies_only === true),
				config.model.id !== before.agent.model_id,
				config.model.provider_credential_id !== before.agent.provider_credential_id,
				config.model.effort !== before.agent.model_effort,
				config.system !== (before.agent.has_system ? before.agent.system : null),
				config.description !== (before.agent.has_description ? before.agent.description : null),
				config.mcp_servers !== before.agent.mcp_servers,
				config.tools !== before.agent.tools,
				config.skills !== before.agent.skills,
				config.subagents !== before.agent.subagents,
				config.metadata !== before.agent.metadata,
				[
					after.agent.status === "active",
					after.agent.version === before.agent.version,
					after.agent.current_version_id === before.agent.current_version_id,
				].every((ok) => ok),
			].some((ok) => ok)
		},
	},
	reply: (states) => ({
		version: states.agent.version,
		version_id: AgentVersionId.make(states.agent.current_version_id, { disableChecks: true }),
	}),
}) {}
