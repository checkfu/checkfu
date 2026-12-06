import * as Domain from "@alchemy.run/domain"
import { Agent } from "../Agent/Agent.aggregate.ts"
import { pinnedAgentSkills } from "../Agent/AgentSkills.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import { admissionRefusal } from "../Session/AdmissionRefusal.ts"
import { SessionAlreadyExists, SessionCreated } from "../Session/CreateSession.command.ts"
import {
	SessionStatusRunning,
	UserMessage,
	messageContent,
} from "../Session/SendUserMessage.command.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { OpenAutomationSession } from "./OpenAutomationSession.command.ts"

export class OpenAutomationSessionDecision extends Domain.Decision(OpenAutomationSession, {
	reads: { agent: Agent, environment: Environment, session: Session },
	keyOf: (cmd) => ({
		agent: cmd.agent_id,
		environment: cmd.environment_id,
		session: cmd.session_id,
	}),
	decide: ({ agent, environment, session }, cmd) => {
		if (session.state._tag !== "Uninitialized") {
			return new SessionAlreadyExists({ session_id: session.id })
		}
		const {
			_tag: _command,
			session_id: _sessionId,
			workspace_id,
			agent_id: _agentId,
			environment_id: _environmentId,
			agent_version,
			text,
			incoming_text,
			repository_tokens: _repositoryTokens,
			...creation
		} = cmd
		const pinnedVersion = agent_version ?? agent.state.version
		const refused = admissionRefusal(agent, environment, pinnedVersion, cmd, workspace_id)
		if (refused !== undefined) {
			return refused
		}
		return [
			session.record(
				new SessionCreated({
					...creation,
					workspace_id,
					agent_id: agent.id,
					agent_version: pinnedVersion,
					environment_id: environment.id,
					agent_skills: pinnedAgentSkills(agent.state, pinnedVersion),
					...(creation.automation_id === undefined
						? {}
						: { unattended: { custom_tools: "refuse" as const } }),
				}),
			),
			...(incoming_text === undefined
				? []
				: [session.record(new UserMessage({ content: messageContent(incoming_text) }))]),
			session.record(new UserMessage({ content: messageContent(text) })),
			session.record(new SessionStatusRunning({ turn: 1 })),
		]
	},
	transitions: {
		OnlyActiveAgentAndEnvironmentOpenAnAutomationSession: ({ before, after, command }) =>
			[
				before.agent.status === "active",
				before.environment.status === "active",
				before.agent.workspace_id === command.workspace_id,
				before.environment.workspace_id === command.workspace_id,
				before.session._tag === "Uninitialized",
				after.session._tag === "Running" && after.session.workspace_id === command.workspace_id,
			].every((ok) => ok),
		AnAutomationSessionOpensOnItsFirstTurnWithNothingQueued: ({ after, command, events }) =>
			after.session._tag === "Running" &&
			after.session.turn === 1 &&
			after.session.pending_user_messages === 0 &&
			events.length === (command.incoming_text === undefined ? 3 : 4),
		AnAutomationSessionPinsAVersionWithinTheAgentHead: ({ before, command }) =>
			command.agent_version === null || command.agent_version <= before.agent.version,
		AnAutomationSessionRecordsItsAutomation: ({ command, events }) =>
			events.some(
				(event) =>
					event._tag === "session.created" && event.automation_id === command.automation_id,
			),
		FirstTurnAdmissionKeepsGivenCredentials: ({ command, events }) =>
			events.some(
				(event) =>
					event._tag === "session.created" &&
					event.mcp_server_credentials === command.mcp_server_credentials &&
					event.machine_credentials === command.machine_credentials,
			),
		OpeningAnAutomationSessionLeavesAgentAndEnvironmentUnchanged: ({ before, after }) =>
			[
				after.agent.status === before.agent.status,
				after.agent.version === before.agent.version,
				after.environment.status === before.environment.status,
				after.environment.version === before.environment.version,
			].every((ok) => ok),
	},
}) {}
