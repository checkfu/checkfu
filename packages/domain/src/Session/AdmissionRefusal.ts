import * as Boolean from "effect/Boolean"
import type { AgentState } from "../Agent/Agent.aggregate.ts"
import type { AgentId } from "../Agent/Agent.id.ts"
import { AgentArchivedError } from "../Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../Agent/AgentNotFound.rejection.ts"
import type { EnvironmentState } from "../Environment/Environment.aggregate.ts"
import type { EnvironmentId } from "../Environment/Environment.id.ts"
import { EnvironmentArchivedError } from "../Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../Environment/EnvironmentNotFound.rejection.ts"
import { SelfHostedSecretsUnavailable } from "../Environment/SelfHostedSecretsUnavailable.rejection.ts"
import { AgentVersionNotFound } from "./AdmitSession.command.ts"

export const agentRefusal = (
	agent: { readonly id: AgentId; readonly state: AgentState },
	pinned: number,
	workspaceId: string,
) => {
	if (Boolean.some([agent.state.status === "", agent.state.workspace_id !== workspaceId])) {
		return new AgentNotFound({ agent_id: agent.id })
	}
	if (agent.state.status !== "active") {
		return new AgentArchivedError({ agent_id: agent.id })
	}
	if (pinned > agent.state.version) {
		return new AgentVersionNotFound({ agent_id: agent.id, version: pinned })
	}
	return undefined
}

export const environmentRefusal = (
	environment: {
		readonly id: EnvironmentId
		readonly state: EnvironmentState
	},
	workspaceId: string,
) => {
	if (
		Boolean.some([
			environment.state.status === "",
			environment.state.status === "deleted",
			environment.state.workspace_id !== workspaceId,
		])
	) {
		return new EnvironmentNotFound({ environment_id: environment.id })
	}
	if (environment.state.status !== "active") {
		return new EnvironmentArchivedError({ environment_id: environment.id })
	}
	return undefined
}

export const admissionRefusal = (
	agent: { readonly id: AgentId; readonly state: AgentState },
	environment: { readonly id: EnvironmentId; readonly state: EnvironmentState },
	pinned: number,
	inputs: {
		readonly machine_credentials?: string | undefined
		readonly repository_tokens?: true | undefined
	},
	workspaceId: string,
) =>
	agentRefusal(agent, pinned, workspaceId) ??
	environmentRefusal(environment, workspaceId) ??
	(environment.state.config !== null &&
	environment.state.config.type === "self_hosted" &&
	(inputs.machine_credentials !== undefined || inputs.repository_tokens === true)
		? new SelfHostedSecretsUnavailable({ environment_id: environment.id })
		: undefined)
