import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import { Agent } from "../Agent/Agent.aggregate.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import { AgentArchivedError } from "../Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../Agent/AgentNotFound.rejection.ts"
import { EnvironmentArchivedError } from "../Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../Environment/EnvironmentNotFound.rejection.ts"
import { AgentVersionNotFound } from "../Session/AdmitSession.command.ts"
import { AutomationGraphUnusable, AutomationScheduleUnusable } from "./AdmitAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { isUsableGraphText } from "./Graph.ts"
import {
	automationScheduleFields,
	isUsableAutomationSchedule,
	changesSchedule,
} from "./Schedule.ts"
import {
	AutomationRevisionConflict,
	AutomationUpdated,
	UpdateAutomation,
} from "./UpdateAutomation.command.ts"

export class UpdateAutomationDecision extends Domain.Decision(UpdateAutomation, {
	reads: { agent: Agent, environment: Environment, automation: Automation },
	keyOf: (cmd) => ({
		agent: cmd.agent_id === null ? [] : [cmd.agent_id],
		environment: cmd.environment_id === null ? [] : [cmd.environment_id],
		automation: cmd.automation_id,
	}),
	decide: ({ agent: [agent], environment: [environment], automation }, cmd) => {
		const current = automation.state
		if (current.status === "") {
			return new AutomationNotFound({ automation_id: automation.id })
		}
		if (current.status === "archived") {
			return new AutomationArchivedError({ automation_id: automation.id })
		}
		if (cmd.expected_revision !== current.revision) {
			return new AutomationRevisionConflict({
				automation_id: automation.id,
				expected_revision: cmd.expected_revision,
				current_revision: current.revision,
			})
		}
		const agentVersion = agent === undefined ? 0 : (cmd.agent_version ?? agent.state.version)
		const agentChanged = Boolean.some([
			(cmd.agent_id ?? "") !== current.agent_id,
			agentVersion !== current.agent_version,
		])
		const environmentChanged = (cmd.environment_id ?? "") !== current.environment_id
		const scheduleChanged = changesSchedule(cmd.schedule, current)
		if (!Boolean.some([cmd.content_changed, agentChanged, environmentChanged, scheduleChanged])) {
			return []
		}
		if (!isUsableAutomationSchedule(cmd.schedule)) {
			const fields = automationScheduleFields(cmd.schedule)
			return new AutomationScheduleUnusable({
				expression: fields.schedule_expression,
				timezone: fields.schedule_timezone,
			})
		}
		if (!isUsableGraphText(cmd.graph, cmd.text ?? undefined, cmd)) {
			return new AutomationGraphUnusable()
		}
		if (agentChanged && agent !== undefined) {
			if (
				Boolean.some([agent.state.status === "", agent.state.workspace_id !== current.workspace_id])
			) {
				return new AgentNotFound({ agent_id: agent.id })
			}
			if (agent.state.status !== "active") {
				return new AgentArchivedError({ agent_id: agent.id })
			}
			if (agentVersion > agent.state.version) {
				return new AgentVersionNotFound({ agent_id: agent.id, version: agentVersion })
			}
		}
		if (environmentChanged && environment !== undefined) {
			if (
				Boolean.some([
					environment.state.status === "",
					environment.state.status === "deleted",
					environment.state.workspace_id !== current.workspace_id,
				])
			) {
				return new EnvironmentNotFound({ environment_id: environment.id })
			}
			if (environment.state.status !== "active") {
				return new EnvironmentArchivedError({ environment_id: environment.id })
			}
		}
		const rescheduled = Boolean.every([current.status === "active", scheduleChanged])
		const {
			_tag,
			automation_id: _automationId,
			expected_revision: _expectedRevision,
			content_changed: _contentChanged,
			...configuration
		} = cmd
		return [
			automation.record(
				new AutomationUpdated({
					...configuration,
					agent_id: cmd.agent_id,
					agent_version: agent === undefined ? null : agentVersion,
					environment_id: cmd.environment_id,
					revision: current.revision + 1,
					activation: rescheduled ? current.activation + 1 : current.activation,
					rescheduled,
				}),
			),
		]
	},
	reply: (states) => ({ revision: states.automation.revision }),
	transitions: {
		AChangedAgentIsActiveAndHasThePinnedVersion: ({ before, after, command }) =>
			after.automation.revision === before.automation.revision ||
			before.agent.every((agent) => {
				const version = command.agent_version ?? agent.version
				return (
					(command.agent_id === before.automation.agent_id &&
						version === before.automation.agent_version) ||
					(agent.status === "active" &&
						agent.workspace_id === before.automation.workspace_id &&
						version <= agent.version)
				)
			}),
		AChangedEnvironmentIsActive: ({ before, after, command }) =>
			after.automation.revision === before.automation.revision ||
			command.environment_id === before.automation.environment_id ||
			before.environment.every(
				(environment) =>
					environment.status === "active" &&
					environment.workspace_id === before.automation.workspace_id,
			),
		AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
			Boolean.some([
				after.automation.revision === before.automation.revision,
				isUsableAutomationSchedule(command.schedule),
			]),
		AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
			Boolean.some([
				after.automation.revision === before.automation.revision,
				isUsableGraphText(command.graph, command.text ?? undefined, command),
			]),
		AnUpdateNeedsTheCurrentRevisionOfALiveAutomation: ({ before, after, command }) =>
			Boolean.some([
				after.automation.revision === before.automation.revision,
				Boolean.every([
					command.expected_revision === before.automation.revision,
					Boolean.some([
						before.automation.status === "active",
						before.automation.status === "paused",
					]),
					after.automation.revision === before.automation.revision + 1,
					after.automation.status === before.automation.status,
				]),
			]),
		OnlyANewScheduleOnAnActiveAutomationRestartsIt: ({ before, after, command }) => {
			const restarts = Boolean.every([
				before.automation.status === "active",
				changesSchedule(command.schedule, before.automation),
				after.automation.revision > before.automation.revision,
			])
			return Boolean.some([
				Boolean.every([restarts, after.automation.activation === before.automation.activation + 1]),
				Boolean.every([!restarts, after.automation.activation === before.automation.activation]),
			])
		},
	},
}) {}
