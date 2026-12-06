import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import { Agent } from "../Agent/Agent.aggregate.ts"
import { AgentArchivedError } from "../Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../Agent/AgentNotFound.rejection.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import { EnvironmentArchivedError } from "../Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../Environment/EnvironmentNotFound.rejection.ts"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"
import { AgentVersionNotFound } from "../Session/AdmitSession.command.ts"
import {
	AdmitAutomation,
	AutomationGraphUnusable,
	AutomationLimitReached,
	AutomationScheduleUnusable,
} from "./AdmitAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import {
	AutomationCapacity,
	AutomationSlotReserved,
	MAX_LIVE_AUTOMATIONS,
} from "./AutomationCapacity.aggregate.ts"
import { AUTOMATION_CAPACITY } from "./AutomationCapacity.id.ts"
import { AutomationAlreadyExists, AutomationCreated } from "./CreateAutomation.command.ts"
import { isUsableGraphText } from "./Graph.ts"
import { automationScheduleFields, isUsableAutomationSchedule } from "./Schedule.ts"

export class AdmitAutomationDecision extends Domain.Decision(AdmitAutomation, {
	reads: {
		agent: Agent,
		environment: Environment,
		capacity: AutomationCapacity,
		automation: Automation,
	},
	keyOf: (cmd) => ({
		agent: cmd.agent_id,
		environment: cmd.environment_id,
		capacity: cmd.capacity_id,
		automation: cmd.automation_id,
	}),
	decide: ({ agent, environment, capacity, automation }, cmd) => {
		if (automation.state.status !== "") {
			return new AutomationAlreadyExists({ automation_id: automation.id })
		}
		if (!isUsableAutomationSchedule(cmd.schedule)) {
			const fields = automationScheduleFields(cmd.schedule)
			return new AutomationScheduleUnusable({
				expression: fields.schedule_expression,
				timezone: fields.schedule_timezone,
			})
		}
		if (!isUsableGraphText(cmd.graph, cmd.text)) {
			return new AutomationGraphUnusable()
		}
		if (Boolean.some([agent.state.status === "", agent.state.workspace_id !== cmd.workspace_id])) {
			return new AgentNotFound({ agent_id: agent.id })
		}
		if (agent.state.status !== "active") {
			return new AgentArchivedError({ agent_id: agent.id })
		}
		if (cmd.agent_version !== null && cmd.agent_version > agent.state.version) {
			return new AgentVersionNotFound({ agent_id: agent.id, version: cmd.agent_version })
		}
		if (
			Boolean.some([
				environment.state.status === "",
				environment.state.status === "deleted",
				environment.state.workspace_id !== cmd.workspace_id,
			])
		) {
			return new EnvironmentNotFound({ environment_id: environment.id })
		}
		if (environment.state.status !== "active") {
			return new EnvironmentArchivedError({ environment_id: environment.id })
		}
		if (capacity.state.reserved >= MAX_LIVE_AUTOMATIONS) {
			return new AutomationLimitReached({ limit: MAX_LIVE_AUTOMATIONS })
		}
		const { _tag, automation_id: _automationId, capacity_id, workspace_id, ...creation } = cmd
		return [
			automation.record(
				new AutomationCreated({
					workspace_id,
					...(capacity_id === AUTOMATION_CAPACITY ? {} : { capacity_id }),
					...creation,
					metadata: creation.metadata ?? EMPTY_RESOURCE_METADATA,
					agent_id: agent.id,
					agent_version: creation.agent_version ?? agent.state.version,
					environment_id: environment.id,
				}),
			),
			capacity.record(new AutomationSlotReserved({ automation_id: automation.id })),
		]
	},
	transitions: {
		AnAdmittedAutomationHasAUsableSchedule: ({ command }) =>
			isUsableAutomationSchedule(command.schedule),
		AnAdmittedAutomationHasAUsableGraph: ({ command }) =>
			isUsableGraphText(command.graph, command.text),
		OnlyActiveAgentAndEnvironmentAdmitAutomation: ({ before, after, command }) =>
			[
				before.agent.status === "active",
				before.environment.status === "active",
				before.agent.workspace_id === command.workspace_id,
				before.environment.workspace_id === command.workspace_id,
				before.automation.status === "",
				after.automation.status === "active",
				after.automation.workspace_id === command.workspace_id,
			].every((ok) => ok),
		PinnedVersionWithinAgentHead: ({ before, command }) =>
			command.agent_version === null || command.agent_version <= before.agent.version,
		AdmissionTakesOneSlotWithinTheLimit: ({ before, after }) =>
			[
				before.capacity.reserved < MAX_LIVE_AUTOMATIONS,
				after.capacity.reserved === before.capacity.reserved + 1,
			].every((ok) => ok),
		AdmissionLeavesAgentAndEnvironmentUnchanged: ({ before, after }) =>
			[
				after.agent.status === before.agent.status,
				after.agent.version === before.agent.version,
				after.environment.status === before.environment.status,
				after.environment.version === before.environment.version,
			].every((ok) => ok),
	},
}) {}
