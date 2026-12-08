import * as Domain from "@alchemy.run/domain"
import * as Boolean from "effect/Boolean"
import { Agent } from "../Agent/Agent.aggregate.ts"
import type { AgentState } from "../Agent/Agent.aggregate.ts"
import type { AgentId } from "../Agent/Agent.id.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import type { EnvironmentState } from "../Environment/Environment.aggregate.ts"
import type { EnvironmentId } from "../Environment/Environment.id.ts"
import { AgentArchivedError } from "../Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../Agent/AgentNotFound.rejection.ts"
import { EnvironmentArchivedError } from "../Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../Environment/EnvironmentNotFound.rejection.ts"
import { AgentVersionNotFound } from "../Session/AdmitSession.command.ts"
import { AutomationGraphUnusable, AutomationScheduleUnusable } from "./AdmitAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import type { AutomationState } from "./Automation.aggregate.ts"
import type { AutomationId } from "./Automation.id.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import { isUsableGraphWithDefaults } from "./Graph.ts"
import {
	automationScheduleFields,
	isUsableAutomationSchedule,
	changesSchedule,
} from "./Schedule.ts"
import {
	AutomationDefaultAgentChangeNeedsAdmission,
	AutomationDefaultReferencesUnavailable,
	AutomationRevisionConflict,
	AutomationUpdated,
	UpdateAutomation,
	UpdateAutomationWithAgent,
	UpdateAutomationWithEnvironment,
	UpdateAutomationWithoutDefaults,
} from "./UpdateAutomation.command.ts"

type Update = UpdateAutomationWithoutDefaults
type UpdateCommand =
	| Update
	| UpdateAutomation
	| UpdateAutomationWithAgent
	| UpdateAutomationWithEnvironment
type Defaults = Pick<AutomationUpdated, "agent_id" | "agent_version" | "environment_id">
type StateChange = { readonly before: AutomationState; readonly after: AutomationState }

const hasUsableGraph = (update: Pick<Update, "graph" | "text">, defaults: Defaults) =>
	isUsableGraphWithDefaults(
		update.graph,
		update.text,
		defaults.agent_id !== "",
		defaults.environment_id !== "",
	)

const planUpdate = (
	id: AutomationId,
	current: AutomationState,
	update: UpdateCommand,
	defaults: Defaults,
) => {
	if (current.status === "") {
		return new AutomationNotFound({ automation_id: id })
	}
	if (current.status === "archived") {
		return new AutomationArchivedError({ automation_id: id })
	}
	if (update.expected_revision !== current.revision) {
		return new AutomationRevisionConflict({
			automation_id: id,
			expected_revision: update.expected_revision,
			current_revision: current.revision,
		})
	}
	const scheduleChanged = changesSchedule(update.schedule, current)
	if (
		!Boolean.some([
			update.content_changed,
			defaults.agent_id !== current.agent_id,
			defaults.agent_version !== current.agent_version,
			defaults.environment_id !== current.environment_id,
			scheduleChanged,
		])
	) {
		return null
	}
	if (!isUsableAutomationSchedule(update.schedule, update.graph)) {
		const fields = automationScheduleFields(update.schedule)
		return new AutomationScheduleUnusable({
			expression: fields.schedule_expression,
			timezone: fields.schedule_timezone,
		})
	}
	if (!hasUsableGraph(update, defaults)) {
		return new AutomationGraphUnusable()
	}
	return { _tag: "Apply" as const, scheduleChanged }
}

export const automationUpdated = (
	current: AutomationState,
	update: Pick<
		AutomationUpdated,
		| "name"
		| "description"
		| "text"
		| "schedule"
		| "session_inputs"
		| "metadata"
		| "graph"
		| "platform_triggers"
		| "polling"
	>,
	defaults: Defaults,
	scheduleChanged: boolean,
) => {
	const rescheduled = Boolean.every([current.status === "active", scheduleChanged])
	return new AutomationUpdated({
		name: update.name,
		description: update.description,
		text: update.text,
		schedule: update.schedule,
		session_inputs: update.session_inputs,
		metadata: update.metadata,
		graph: update.graph,
		platform_triggers: update.platform_triggers,
		polling: update.polling,
		...defaults,
		revision: current.revision + 1,
		activation: rescheduled ? current.activation + 1 : current.activation,
		rescheduled,
	})
}

export const agentIsAvailable = (workspace: string, agent: AgentState, version: number): boolean =>
	Boolean.every([
		agent.status === "active",
		agent.workspace_id === workspace,
		version <= agent.version,
	])

export const environmentIsAvailable = (workspace: string, environment: EnvironmentState): boolean =>
	Boolean.every([environment.status === "active", environment.workspace_id === workspace])

const validateAgent = (
	current: AutomationState,
	agent_id: AgentId,
	version: number,
	agent: AgentState,
) => {
	if (agentIsAvailable(current.workspace_id, agent, version)) {
		return null
	}
	if (Boolean.some([agent.status === "", agent.workspace_id !== current.workspace_id])) {
		return new AgentNotFound({ agent_id })
	}
	return agent.status !== "active"
		? new AgentArchivedError({ agent_id })
		: new AgentVersionNotFound({ agent_id, version })
}

const validateEnvironment = (
	current: AutomationState,
	environment_id: EnvironmentId,
	environment: EnvironmentState,
) => {
	if (environmentIsAvailable(current.workspace_id, environment)) {
		return null
	}
	return Boolean.some([
		environment.status === "",
		environment.status === "deleted",
		environment.workspace_id !== current.workspace_id,
	])
		? new EnvironmentNotFound({ environment_id })
		: new EnvironmentArchivedError({ environment_id })
}

const changedAgentIsAvailable = (
	{ before, after }: StateChange,
	agent: AgentState,
	version: number,
) =>
	Boolean.some([
		after.revision === before.revision,
		agentIsAvailable(before.workspace_id, agent, version),
	])

const changedEnvironmentIsAvailable = (
	{ before, after }: StateChange,
	environment: EnvironmentState,
) =>
	Boolean.some([
		after.revision === before.revision,
		environmentIsAvailable(before.workspace_id, environment),
	])

const storesUsableSchedule = (
	{ before, after }: StateChange,
	command: Pick<Update, "schedule" | "graph">,
) =>
	Boolean.some([
		after.revision === before.revision,
		isUsableAutomationSchedule(command.schedule, command.graph),
	])

const storesUsableGraph = (
	{ before, after }: StateChange,
	command: Pick<Update, "graph" | "text">,
	defaults: Defaults,
) => Boolean.some([after.revision === before.revision, hasUsableGraph(command, defaults)])

const updatesLiveRevision = ({ before, after }: StateChange, revision: number) =>
	Boolean.some([
		after.revision === before.revision,
		Boolean.every([
			revision === before.revision,
			Boolean.some([before.status === "active", before.status === "paused"]),
			after.revision === before.revision + 1,
			after.status === before.status,
		]),
	])

const activeScheduleChangeRestarts = (
	{ before, after }: StateChange,
	schedule: Update["schedule"],
) => {
	const restarts = Boolean.every([
		before.status === "active",
		changesSchedule(schedule, before),
		after.revision > before.revision,
	])
	return Boolean.some([
		Boolean.every([restarts, after.activation === before.activation + 1]),
		Boolean.every([!restarts, after.activation === before.activation]),
	])
}

const retainedAgent = (state: AutomationState, clear: boolean) =>
	clear
		? { agent_id: "", agent_version: 0 }
		: { agent_id: state.agent_id, agent_version: state.agent_version }

const retainedEnvironment = (state: AutomationState, clear: boolean) =>
	clear ? "" : state.environment_id

const retainedDefaults = (state: AutomationState, command: UpdateAutomationWithoutDefaults) => ({
	...retainedAgent(state, command.clear_agent),
	environment_id: retainedEnvironment(state, command.clear_environment),
})

export class UpdateAutomationDecision extends Domain.Decision(UpdateAutomation, {
	reads: { automation: Automation, agent: Agent, environment: Environment },
	keyOf: (command) => ({
		automation: command.automation_id,
		agent: command.agent_id,
		environment: command.environment_id,
	}),
	decide: ({ automation, agent, environment }, command) => {
		const { agent_id, agent_version, environment_id } = command
		const defaults = { agent_id, agent_version, environment_id }
		const updated = planUpdate(automation.id, automation.state, command, defaults)
		if (updated === null) {
			return []
		}
		if (updated._tag !== "Apply") {
			return updated
		}
		const agent_found = Boolean.every([
			agent.state.status !== "",
			agent.state.workspace_id === automation.state.workspace_id,
		])
		const agent_active = agent.state.status === "active"
		const agent_version_found = agent_version <= agent.state.version
		const environment_found = Boolean.every([
			environment.state.status !== "",
			environment.state.status !== "deleted",
			environment.state.workspace_id === automation.state.workspace_id,
		])
		if (
			!Boolean.every([
				agent_found,
				agent_active,
				agent_version_found,
				environment_found,
				environment.state.status === "active",
			])
		) {
			return new AutomationDefaultReferencesUnavailable({
				...defaults,
				agent_found,
				agent_active,
				agent_version_found,
				environment_found,
			})
		}
		return [
			automation.record(
				automationUpdated(automation.state, command, defaults, updated.scheduleChanged),
			),
		]
	},
	reply: (states) => ({ revision: states.automation.revision }),
	transitions: {
		AChangedAgentIsActiveAndHasThePinnedVersion: ({ before, after, command }) =>
			changedAgentIsAvailable(
				{ before: before.automation, after: after.automation },
				before.agent,
				command.agent_version,
			),
		AChangedEnvironmentIsActive: ({ before, after }) =>
			changedEnvironmentIsAvailable(
				{ before: before.automation, after: after.automation },
				before.environment,
			),
		AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
			storesUsableSchedule({ before: before.automation, after: after.automation }, command),
		AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
			storesUsableGraph({ before: before.automation, after: after.automation }, command, {
				agent_id: command.agent_id,
				agent_version: command.agent_version,
				environment_id: command.environment_id,
			}),
		AnUpdateNeedsTheCurrentRevisionOfALiveAutomation: ({ before, after, command }) =>
			updatesLiveRevision(
				{ before: before.automation, after: after.automation },
				command.expected_revision,
			),
		OnlyANewScheduleOnAnActiveAutomationRestartsIt: ({ before, after, command }) =>
			activeScheduleChangeRestarts(
				{ before: before.automation, after: after.automation },
				command.schedule,
			),
	},
}) {}

export class UpdateAutomationWithAgentDecision extends Domain.Decision(UpdateAutomationWithAgent, {
	reads: { automation: Automation, agent: Agent },
	keyOf: (command) => ({ automation: command.automation_id, agent: command.agent_id }),
	decide: ({ automation, agent }, command) => {
		const defaults = {
			agent_id: command.agent_id,
			agent_version: command.agent_version,
			environment_id: retainedEnvironment(automation.state, command.clear_environment),
		}
		const updated = planUpdate(automation.id, automation.state, command, defaults)
		if (updated === null) {
			return []
		}
		if (updated._tag !== "Apply") {
			return updated
		}
		return (
			validateAgent(automation.state, command.agent_id, command.agent_version, agent.state) ?? [
				automation.record(
					automationUpdated(automation.state, command, defaults, updated.scheduleChanged),
				),
			]
		)
	},
	reply: (states) => ({ revision: states.automation.revision }),
	transitions: {
		AChangedAgentIsActiveAndHasThePinnedVersion: ({ before, after, command }) =>
			changedAgentIsAvailable(
				{ before: before.automation, after: after.automation },
				before.agent,
				command.agent_version,
			),
		AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
			storesUsableSchedule({ before: before.automation, after: after.automation }, command),
		AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
			storesUsableGraph({ before: before.automation, after: after.automation }, command, {
				agent_id: command.agent_id,
				agent_version: command.agent_version,
				environment_id: retainedEnvironment(before.automation, command.clear_environment),
			}),
		AnUpdateNeedsTheCurrentRevisionOfALiveAutomation: ({ before, after, command }) =>
			updatesLiveRevision(
				{ before: before.automation, after: after.automation },
				command.expected_revision,
			),
		OnlyANewScheduleOnAnActiveAutomationRestartsIt: ({ before, after, command }) =>
			activeScheduleChangeRestarts(
				{ before: before.automation, after: after.automation },
				command.schedule,
			),
	},
}) {}

const retainsOrClearsAgent = (
	current: AutomationState,
	defaults: Pick<Defaults, "agent_id" | "agent_version">,
) =>
	Boolean.some([
		Boolean.every([defaults.agent_id === "", defaults.agent_version === 0]),
		Boolean.every([
			defaults.agent_id === current.agent_id,
			defaults.agent_version === current.agent_version,
		]),
	])

export class UpdateAutomationWithEnvironmentDecision extends Domain.Decision(
	UpdateAutomationWithEnvironment,
	{
		reads: { automation: Automation, environment: Environment },
		keyOf: (command) => ({
			automation: command.automation_id,
			environment: command.environment_id,
		}),
		decide: ({ automation, environment }, command) => {
			const { agent_id, agent_version, environment_id } = command
			const defaults = { agent_id, agent_version, environment_id }
			const updated = planUpdate(automation.id, automation.state, command, defaults)
			if (updated === null) {
				return []
			}
			if (updated._tag !== "Apply") {
				return updated
			}
			if (!retainsOrClearsAgent(automation.state, defaults)) {
				return new AutomationDefaultAgentChangeNeedsAdmission({ automation_id: automation.id })
			}
			return (
				validateEnvironment(automation.state, command.environment_id, environment.state) ?? [
					automation.record(
						automationUpdated(automation.state, command, defaults, updated.scheduleChanged),
					),
				]
			)
		},
		reply: (states) => ({ revision: states.automation.revision }),
		transitions: {
			AChangedEnvironmentIsActive: ({ before, after }) =>
				changedEnvironmentIsAvailable(
					{ before: before.automation, after: after.automation },
					before.environment,
				),
			AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
				storesUsableSchedule({ before: before.automation, after: after.automation }, command),
			AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
				storesUsableGraph({ before: before.automation, after: after.automation }, command, command),
			AnEnvironmentUpdateOnlyRetainsOrClearsTheAgent: ({ before, after }) =>
				Boolean.some([
					after.automation.revision === before.automation.revision,
					retainsOrClearsAgent(before.automation, after.automation),
				]),
			AnUpdateNeedsTheCurrentRevisionOfALiveAutomation: ({ before, after, command }) =>
				updatesLiveRevision(
					{ before: before.automation, after: after.automation },
					command.expected_revision,
				),
			OnlyANewScheduleOnAnActiveAutomationRestartsIt: ({ before, after, command }) =>
				activeScheduleChangeRestarts(
					{ before: before.automation, after: after.automation },
					command.schedule,
				),
		},
	},
) {}

export class UpdateAutomationWithoutDefaultsDecision extends Domain.Decision(
	UpdateAutomationWithoutDefaults,
	{
		reads: { automation: Automation },
		keyOf: (command) => ({ automation: command.automation_id }),
		decide: ({ automation }, command) => {
			const defaults = retainedDefaults(automation.state, command)
			const updated = planUpdate(automation.id, automation.state, command, defaults)
			if (updated === null) {
				return []
			}
			if (updated._tag !== "Apply") {
				return updated
			}
			return [
				automation.record(
					automationUpdated(automation.state, command, defaults, updated.scheduleChanged),
				),
			]
		},
		reply: (states) => ({ revision: states.automation.revision }),
		transitions: {
			AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
				storesUsableSchedule({ before: before.automation, after: after.automation }, command),
			AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
				storesUsableGraph(
					{ before: before.automation, after: after.automation },
					command,
					retainedDefaults(before.automation, command),
				),
			AnUpdateNeedsTheCurrentRevisionOfALiveAutomation: ({ before, after, command }) =>
				updatesLiveRevision(
					{ before: before.automation, after: after.automation },
					command.expected_revision,
				),
			OnlyANewScheduleOnAnActiveAutomationRestartsIt: ({ before, after, command }) =>
				activeScheduleChangeRestarts(
					{ before: before.automation, after: after.automation },
					command.schedule,
				),
		},
	},
) {}
