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
	UpdateAutomationWithAgent,
	UpdateAutomationWithEnvironment,
	UpdateAutomationWithoutDefaults,
} from "./UpdateAutomation.command.ts"

type Update = UpdateAutomationWithoutDefaults
type Defaults = Pick<AutomationUpdated, "agent_id" | "agent_version" | "environment_id">
type StateChange = { readonly before: AutomationState; readonly after: AutomationState }

const planUpdate = (
	id: AutomationId,
	current: AutomationState,
	update: Update | UpdateAutomation | UpdateAutomationWithAgent | UpdateAutomationWithEnvironment,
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
	if (!isUsableAutomationSchedule(update.schedule)) {
		const fields = automationScheduleFields(update.schedule)
		return new AutomationScheduleUnusable({
			expression: fields.schedule_expression,
			timezone: fields.schedule_timezone,
		})
	}
	if (!isUsableGraphText(update.graph, update.text, defaults)) {
		return new AutomationGraphUnusable()
	}
	const rescheduled = Boolean.every([current.status === "active", scheduleChanged])
	const {
		_tag,
		automation_id: _id,
		expected_revision: _expected,
		content_changed: _changed,
		...configuration
	} = update
	return new AutomationUpdated({
		...configuration,
		...defaults,
		revision: current.revision + 1,
		activation: rescheduled ? current.activation + 1 : current.activation,
		rescheduled,
	})
}

const validateAgent = (
	current: AutomationState,
	agent_id: AgentId,
	version: number,
	agent: AgentState,
) => {
	const changed = Boolean.some([agent_id !== current.agent_id, version !== current.agent_version])
	if (
		Boolean.every([
			changed,
			Boolean.some([agent.status === "", agent.workspace_id !== current.workspace_id]),
		])
	) {
		return new AgentNotFound({ agent_id })
	}
	if (Boolean.every([changed, agent.status !== "active"])) {
		return new AgentArchivedError({ agent_id })
	}
	if (Boolean.every([changed, version > agent.version])) {
		return new AgentVersionNotFound({ agent_id, version })
	}
	return null
}

const validateEnvironment = (
	current: AutomationState,
	environment_id: EnvironmentId,
	environment: EnvironmentState,
) => {
	const changed = environment_id !== current.environment_id
	if (
		Boolean.every([
			changed,
			Boolean.some([
				environment.status === "",
				environment.status === "deleted",
				environment.workspace_id !== current.workspace_id,
			]),
		])
	) {
		return new EnvironmentNotFound({ environment_id })
	}
	return Boolean.every([changed, environment.status !== "active"])
		? new EnvironmentArchivedError({ environment_id })
		: null
}

const changedAgentIsAvailable = (
	{ before, after }: StateChange,
	agent: AgentState,
	command: Pick<UpdateAutomation, "agent_id" | "agent_version">,
) =>
	Boolean.some([
		after.revision === before.revision,
		Boolean.every([
			command.agent_id === before.agent_id,
			command.agent_version === before.agent_version,
		]),
		Boolean.every([
			agent.status === "active",
			agent.workspace_id === before.workspace_id,
			command.agent_version <= agent.version,
		]),
	])

const changedEnvironmentIsAvailable = (
	{ before, after }: StateChange,
	environment: EnvironmentState,
	environment_id: string,
) =>
	Boolean.some([
		after.revision === before.revision,
		environment_id === before.environment_id,
		Boolean.every([
			environment.status === "active",
			environment.workspace_id === before.workspace_id,
		]),
	])

const storesUsableSchedule = ({ before, after }: StateChange, schedule: Update["schedule"]) =>
	Boolean.some([after.revision === before.revision, isUsableAutomationSchedule(schedule)])

const storesUsableGraph = (
	{ before, after }: StateChange,
	command: Pick<Update, "graph" | "text">,
	defaults: Defaults,
) =>
	Boolean.some([
		after.revision === before.revision,
		isUsableGraphText(command.graph, command.text, defaults),
	])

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

const withoutDefaults = { agent_id: "", agent_version: 0, environment_id: "" }

export class UpdateAutomationDecision extends Domain.Decision(UpdateAutomation, {
	reads: { automation: Automation, agent: Agent, environment: Environment },
	keyOf: (command) => ({
		automation: command.automation_id,
		agent: command.agent_id,
		environment: command.environment_id,
	}),
	decide: ({ automation, agent, environment }, command) => {
		const { agent_id, agent_version, environment_id } = command
		const updated = planUpdate(automation.id, automation.state, command, {
			agent_id,
			agent_version,
			environment_id,
		})
		if (updated === null) {
			return []
		}
		if (updated._tag !== "automation.updated") {
			return updated
		}
		return (
			validateAgent(automation.state, agent_id, agent_version, agent.state) ??
			validateEnvironment(automation.state, environment_id, environment.state) ?? [
				automation.record(updated),
			]
		)
	},
	reply: (states) => ({ revision: states.automation.revision }),
	transitions: {
		AChangedAgentIsActiveAndHasThePinnedVersion: ({ before, after, command }) =>
			changedAgentIsAvailable(
				{ before: before.automation, after: after.automation },
				before.agent,
				command,
			),
		AChangedEnvironmentIsActive: ({ before, after, command }) =>
			changedEnvironmentIsAvailable(
				{ before: before.automation, after: after.automation },
				before.environment,
				command.environment_id,
			),
		AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
			storesUsableSchedule(
				{ before: before.automation, after: after.automation },
				command.schedule,
			),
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
		const updated = planUpdate(automation.id, automation.state, command, {
			agent_id: command.agent_id,
			agent_version: command.agent_version,
			environment_id: "",
		})
		if (updated === null) {
			return []
		}
		if (updated._tag !== "automation.updated") {
			return updated
		}
		return (
			validateAgent(automation.state, command.agent_id, command.agent_version, agent.state) ?? [
				automation.record(updated),
			]
		)
	},
	reply: (states) => ({ revision: states.automation.revision }),
	transitions: {
		AChangedAgentIsActiveAndHasThePinnedVersion: ({ before, after, command }) =>
			changedAgentIsAvailable(
				{ before: before.automation, after: after.automation },
				before.agent,
				command,
			),
		AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
			storesUsableSchedule(
				{ before: before.automation, after: after.automation },
				command.schedule,
			),
		AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
			storesUsableGraph({ before: before.automation, after: after.automation }, command, {
				agent_id: command.agent_id,
				agent_version: command.agent_version,
				environment_id: "",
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

export class UpdateAutomationWithEnvironmentDecision extends Domain.Decision(
	UpdateAutomationWithEnvironment,
	{
		reads: { automation: Automation, environment: Environment },
		keyOf: (command) => ({
			automation: command.automation_id,
			environment: command.environment_id,
		}),
		decide: ({ automation, environment }, command) => {
			const updated = planUpdate(automation.id, automation.state, command, {
				agent_id: "",
				agent_version: 0,
				environment_id: command.environment_id,
			})
			if (updated === null) {
				return []
			}
			if (updated._tag !== "automation.updated") {
				return updated
			}
			return (
				validateEnvironment(automation.state, command.environment_id, environment.state) ?? [
					automation.record(updated),
				]
			)
		},
		reply: (states) => ({ revision: states.automation.revision }),
		transitions: {
			AChangedEnvironmentIsActive: ({ before, after, command }) =>
				changedEnvironmentIsAvailable(
					{ before: before.automation, after: after.automation },
					before.environment,
					command.environment_id,
				),
			AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
				storesUsableSchedule(
					{ before: before.automation, after: after.automation },
					command.schedule,
				),
			AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
				storesUsableGraph({ before: before.automation, after: after.automation }, command, {
					agent_id: "",
					agent_version: 0,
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
	},
) {}

export class UpdateAutomationWithoutDefaultsDecision extends Domain.Decision(
	UpdateAutomationWithoutDefaults,
	{
		reads: { automation: Automation },
		keyOf: (command) => ({ automation: command.automation_id }),
		decide: ({ automation }, command) => {
			const updated = planUpdate(automation.id, automation.state, command, withoutDefaults)
			if (updated === null) {
				return []
			}
			if (updated._tag !== "automation.updated") {
				return updated
			}
			return [automation.record(updated)]
		},
		reply: (states) => ({ revision: states.automation.revision }),
		transitions: {
			AnUpdateStoresOnlyAUsableSchedule: ({ before, after, command }) =>
				storesUsableSchedule(
					{ before: before.automation, after: after.automation },
					command.schedule,
				),
			AnUpdateStoresOnlyAUsableGraph: ({ before, after, command }) =>
				storesUsableGraph(
					{ before: before.automation, after: after.automation },
					command,
					withoutDefaults,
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
