import * as Domain from "@alchemy.run/domain"
import type { Read, Transition } from "@alchemy.run/domain/Decision"
import * as Boolean from "effect/Boolean"
import * as Schema from "effect/Schema"
import { Agent } from "../Agent/Agent.aggregate.ts"
import { Environment } from "../Environment/Environment.aggregate.ts"
import { BoundedAgentId, BoundedEnvironmentId } from "../Session/AdmitSession.command.ts"
import { AutomationGraphUnusable, AutomationScheduleUnusable } from "./AdmitAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import type { AutomationState } from "./Automation.aggregate.ts"
import {
	AutomationDraft,
	AutomationDraftPublished,
	AutomationDraftUnavailable,
} from "./AutomationDraft.aggregate.ts"
import type { AutomationDraftState } from "./AutomationDraft.aggregate.ts"
import {
	canEditDraft,
	draftEditFields,
	draftEditKeys,
	draftEditRefusal,
	draftEditRejections,
} from "./AutomationDraftEdit.ts"
import type { DraftEdit } from "./AutomationDraftEdit.ts"
import { PositiveInt } from "./AutomationTypes.ts"
import { isUsableGraphWithDefaults } from "./Graph.ts"
import {
	automationScheduleFields,
	changesSchedule,
	isUsableAutomationSchedule,
} from "./Schedule.ts"
import { AutomationRevisionConflict, AutomationUpdated } from "./UpdateAutomation.command.ts"
import {
	agentIsAvailable,
	automationUpdated,
	environmentIsAvailable,
} from "./UpdateAutomation.decision.ts"

export class AutomationDraftDefaultUnavailable extends Domain.Rejection(
	"AutomationDraftDefaultUnavailable",
	{ resource: Schema.Literals(["agent", "environment"]) },
	{
		httpApiStatus: 409,
		description: "Choose an available default Agent or Environment before publishing this draft.",
	},
) {}

const publication = {
	events: [AutomationUpdated, AutomationDraftPublished],
	rejects: [
		...draftEditRejections,
		AutomationRevisionConflict,
		AutomationGraphUnusable,
		AutomationScheduleUnusable,
		AutomationDraftDefaultUnavailable,
	],
	reply: { revision: PositiveInt, draft_revision: PositiveInt },
} as const

export class PublishAutomationDraft extends Domain.Command("PublishAutomationDraft", {
	input: draftEditFields,
	...publication,
}) {}

export class PublishAutomationDraftWithAgent extends Domain.Command(
	"PublishAutomationDraftWithAgent",
	{
		input: { ...draftEditFields, agent_id: BoundedAgentId },
		...publication,
	},
) {}

export class PublishAutomationDraftWithEnvironment extends Domain.Command(
	"PublishAutomationDraftWithEnvironment",
	{
		input: { ...draftEditFields, environment_id: BoundedEnvironmentId },
		...publication,
	},
) {}

export class PublishAutomationDraftWithDefaults extends Domain.Command(
	"PublishAutomationDraftWithDefaults",
	{
		input: { ...draftEditFields, agent_id: BoundedAgentId, environment_id: BoundedEnvironmentId },
		...publication,
	},
) {}

interface PublicationState {
	readonly automation: AutomationState
	readonly draft: AutomationDraftState
}

type PublicationTransition = Transition<
	PublicationState,
	DraftEdit,
	AutomationUpdated | AutomationDraftPublished
>

const decidePublication = (
	automation: Read<typeof Automation>,
	draft: Read<typeof AutomationDraft>,
	command: DraftEdit,
	agent: Read<typeof Agent> | undefined,
	environment: Read<typeof Environment> | undefined,
) => {
	const current = automation.state
	const saved = draft.state
	const refusal = draftEditRefusal(current, saved, command)
	if (refusal !== null) {
		return refusal
	}
	if (saved.status !== "saved") {
		return new AutomationDraftUnavailable()
	}
	const { definition } = saved
	const { agent_id, agent_version, environment_id, graph, schedule, text } = definition
	if (
		!Boolean.every([agent_id === (agent?.id ?? ""), environment_id === (environment?.id ?? "")])
	) {
		return new AutomationDraftUnavailable()
	}
	if (saved.base_revision !== current.revision) {
		return new AutomationRevisionConflict({
			automation_id: automation.id,
			expected_revision: saved.base_revision,
			current_revision: current.revision,
		})
	}
	if (agent !== undefined && !agentIsAvailable(current.workspace_id, agent.state, agent_version)) {
		return new AutomationDraftDefaultUnavailable({ resource: "agent" })
	}
	if (
		environment !== undefined &&
		!environmentIsAvailable(current.workspace_id, environment.state)
	) {
		return new AutomationDraftDefaultUnavailable({ resource: "environment" })
	}
	if (!isUsableAutomationSchedule(schedule, graph)) {
		const fields = automationScheduleFields(schedule)
		return new AutomationScheduleUnusable({
			expression: fields.schedule_expression,
			timezone: fields.schedule_timezone,
		})
	}
	if (
		!Boolean.every([
			(agent_id === "") === (agent_version === 0),
			isUsableGraphWithDefaults(graph, text ?? "", agent_id !== "", environment_id !== ""),
		])
	) {
		return new AutomationGraphUnusable()
	}
	const next = automationUpdated(
		current,
		{ ...definition, metadata: "" },
		{ agent_id, agent_version, environment_id },
		changesSchedule(schedule, current),
	)
	return [
		automation.record(next),
		draft.record(new AutomationDraftPublished({ live_revision: next.revision })),
	]
}

const publicationReply = ({ automation, draft }: PublicationState) => ({
	revision: automation.revision,
	draft_revision: draft.revision,
})

const publishesCurrentDraft = ({ before, command, events }: PublicationTransition) =>
	events.length === 0 ||
	(before.draft.status === "saved" &&
		Boolean.every([
			canEditDraft(before.automation, before.draft, command),
			before.draft.base_revision === before.automation.revision,
		]))

const publishesSavedWorkflow = ({ before, events }: PublicationTransition) => {
	if (events.length === 0) {
		return true
	}
	const { draft } = before
	const updated = events[0]
	if (draft.status !== "saved" || updated?._tag !== "automation.updated") {
		return false
	}
	const { definition } = draft
	return Boolean.every([
		updated.name === definition.name,
		updated.description === definition.description,
		updated.graph === definition.graph,
		updated.text === definition.text,
		updated.agent_id === definition.agent_id,
		updated.agent_version === definition.agent_version,
		updated.environment_id === definition.environment_id,
	])
}

const publishesAndConsumesDraft = ({ before, after, events }: PublicationTransition) =>
	events.length === 0 ||
	(events[1]?._tag === "automation_draft.published" &&
		Boolean.every([
			events.length === 2,
			after.automation.revision === before.automation.revision + 1,
			events[1].live_revision === after.automation.revision,
			after.draft.status === "empty",
			after.draft.revision === before.draft.revision + 1,
		]))

const publicationKeysWithAgent = (command: PublishAutomationDraftWithAgent) => ({
	...draftEditKeys(command),
	agent: command.agent_id,
})

const publicationKeysWithEnvironment = (command: PublishAutomationDraftWithEnvironment) => ({
	...draftEditKeys(command),
	environment: command.environment_id,
})

const publicationKeysWithDefaults = (command: PublishAutomationDraftWithDefaults) => ({
	...draftEditKeys(command),
	agent: command.agent_id,
	environment: command.environment_id,
})

export class PublishAutomationDraftDecision extends Domain.Decision(PublishAutomationDraft, {
	reads: { automation: Automation, draft: AutomationDraft },
	keyOf: draftEditKeys,
	decide: ({ automation, draft }, command) =>
		decidePublication(automation, draft, command, undefined, undefined),
	reply: publicationReply,
	transitions: {
		OnlyTheOwnerCanPublishTheCurrentDraft: publishesCurrentDraft,
		PublishingUsesTheSavedWorkflow: publishesSavedWorkflow,
		PublishingAdvancesTheLiveRevisionAndConsumesTheDraftTogether: publishesAndConsumesDraft,
	},
}) {}

export class PublishAutomationDraftWithAgentDecision extends Domain.Decision(
	PublishAutomationDraftWithAgent,
	{
		reads: { automation: Automation, draft: AutomationDraft, agent: Agent },
		keyOf: publicationKeysWithAgent,
		decide: ({ automation, draft, agent }, command) =>
			decidePublication(automation, draft, command, agent, undefined),
		reply: publicationReply,
		transitions: {
			OnlyTheOwnerCanPublishTheCurrentDraft: publishesCurrentDraft,
			PublishingUsesTheSavedWorkflow: publishesSavedWorkflow,
			PublishingAdvancesTheLiveRevisionAndConsumesTheDraftTogether: publishesAndConsumesDraft,
			PublishingWithAnAgentPinsAnActiveVersionInItsWorkspace: ({
				before,
				after,
				command,
				events,
			}) =>
				events.length === 0 ||
				Boolean.every([
					after.automation.agent_id === command.agent_id,
					agentIsAvailable(
						before.automation.workspace_id,
						before.agent,
						after.automation.agent_version,
					),
				]),
		},
	},
) {}

export class PublishAutomationDraftWithEnvironmentDecision extends Domain.Decision(
	PublishAutomationDraftWithEnvironment,
	{
		reads: { automation: Automation, draft: AutomationDraft, environment: Environment },
		keyOf: publicationKeysWithEnvironment,
		decide: ({ automation, draft, environment }, command) =>
			decidePublication(automation, draft, command, undefined, environment),
		reply: publicationReply,
		transitions: {
			OnlyTheOwnerCanPublishTheCurrentDraft: publishesCurrentDraft,
			PublishingUsesTheSavedWorkflow: publishesSavedWorkflow,
			PublishingAdvancesTheLiveRevisionAndConsumesTheDraftTogether: publishesAndConsumesDraft,
			PublishingWithAnEnvironmentPinsAnActiveEnvironmentInItsWorkspace: ({
				before,
				after,
				command,
				events,
			}) =>
				events.length === 0 ||
				Boolean.every([
					after.automation.environment_id === command.environment_id,
					environmentIsAvailable(before.automation.workspace_id, before.environment),
				]),
		},
	},
) {}

export class PublishAutomationDraftWithDefaultsDecision extends Domain.Decision(
	PublishAutomationDraftWithDefaults,
	{
		reads: {
			automation: Automation,
			draft: AutomationDraft,
			agent: Agent,
			environment: Environment,
		},
		keyOf: publicationKeysWithDefaults,
		decide: ({ automation, draft, agent, environment }, command) =>
			decidePublication(automation, draft, command, agent, environment),
		reply: publicationReply,
		transitions: {
			OnlyTheOwnerCanPublishTheCurrentDraft: publishesCurrentDraft,
			PublishingUsesTheSavedWorkflow: publishesSavedWorkflow,
			PublishingAdvancesTheLiveRevisionAndConsumesTheDraftTogether: publishesAndConsumesDraft,
			PublishingWithAnAgentPinsAnActiveVersionInItsWorkspace: ({
				before,
				after,
				command,
				events,
			}) =>
				events.length === 0 ||
				Boolean.every([
					after.automation.agent_id === command.agent_id,
					agentIsAvailable(
						before.automation.workspace_id,
						before.agent,
						after.automation.agent_version,
					),
				]),
			PublishingWithAnEnvironmentPinsAnActiveEnvironmentInItsWorkspace: ({
				before,
				after,
				command,
				events,
			}) =>
				events.length === 0 ||
				Boolean.every([
					after.automation.environment_id === command.environment_id,
					environmentIsAvailable(before.automation.workspace_id, before.environment),
				]),
		},
	},
) {}
