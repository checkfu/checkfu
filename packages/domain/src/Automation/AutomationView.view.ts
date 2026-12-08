import * as Domain from "@alchemy.run/domain"
import {
	AutomationSnapshot as PublicAutomationSnapshot,
	AutomationWorkflowUsage,
} from "@checkfu/sdk/Schemas"
import {
	AutomationSchedule,
	AutomationSessionInputsText,
	NonNegativeInt,
} from "./AutomationTypes.ts"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { StoredResourceMetadata } from "../ResourceMetadata.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import { AutomationArchived } from "./ArchiveAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationPollSettled } from "./AutomationPoll.command.ts"
import { AutomationCreated } from "./CreateAutomation.command.ts"
import { AutomationGraphText } from "./Graph.ts"
import { PlatformAutomationConfigText } from "./PlatformAutomationTrigger.ts"
import { AutomationPollingText } from "./Polling.ts"
import { AutomationScheduleFiringOmitted } from "./FireAutomation.command.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"
import { AutomationRunStarted } from "./RecordAutomationRunStarted.command.ts"
import {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "./RouteAutomationRun.command.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { addRunUsage } from "./AutomationWorkflowUsage.ts"
import { AutomationFired } from "./RunAutomation.command.ts"
import { UPCOMING_FIRINGS, upcomingOccurrences } from "./Schedule.ts"
import { AutomationUnpaused } from "./ResumeAutomation.command.ts"
import { AutomationUpdated } from "./UpdateAutomation.command.ts"

export const AutomationViewState = Schema.Struct({
	...PublicAutomationSnapshot.fields,
	workspace_id: StoredWorkspaceId,
	schedule: Schema.NullOr(AutomationSchedule),
	delivery_erasure_revision: Schema.optionalKey(NonNegativeInt),
	last_scheduled_run_at: Schema.optionalKey(Schema.DateTimeUtc),
	replaced_firing: Schema.optionalKey(
		Schema.Struct({ activation: NonNegativeInt, scheduled_at: NonNegativeInt }),
	),
	session_inputs: Schema.optionalKey(AutomationSessionInputsText),
	metadata: StoredResourceMetadata,
	graph: Schema.optionalKey(AutomationGraphText),
	platform_triggers: Schema.optionalKey(PlatformAutomationConfigText),
	polling: Schema.optionalKey(AutomationPollingText),
	polling_started_at: Schema.optionalKey(Schema.DateTimeUtc),
	last_poll: Schema.optionalKey(
		Schema.Struct({ at: Schema.DateTimeUtc, problem: Schema.NullOr(Schema.String) }),
	),
	started_count: NonNegativeInt,
	skipped_count: NonNegativeInt,
	workflow_usage: Schema.optionalKey(AutomationWorkflowUsage),
})
export type AutomationSnapshot = typeof AutomationViewState.Type

const upcomingAfter = (schedule: AutomationSnapshot["schedule"], at: DateTime.Utc) => {
	if (schedule === null) {
		return []
	}
	const after = DateTime.toEpochMillis(at)
	if (schedule.type === "once") {
		return schedule.at > after ? [schedule.at] : []
	}
	return upcomingOccurrences(schedule.expression, schedule.timezone, after, UPCOMING_FIRINGS)
}

const withRunUsage = (
	state: AutomationSnapshot | null,
	event: {
		readonly workflow_usage?: Pick<AutomationWorkflowUsage, "steps" | "tool_calls">
	},
) =>
	state === null || event.workflow_usage === undefined
		? state
		: { ...state, workflow_usage: addRunUsage(state.workflow_usage, event.workflow_usage) }

export class AutomationView extends Domain.View("AutomationView", {
	version: 23,
	from: [Automation],
	key: Automation,
	state: Schema.NullOr(AutomationViewState),
	initial: null,
	events: [
		AutomationCreated,
		AutomationUnpaused,
		AutomationUpdated,
		AutomationFired,
		AutomationScheduleFiringOmitted,
		AutomationPollSettled,
		AutomationRunStarted,
		AutomationRunSkipped,
		AutomationRunCompleted,
		AutomationRunCancelled,
		AutomationRunFailed,
		AutomationPaused,
		AutomationArchived,
	],
	evolve: {
		"automation.created": (state, e, ctx) =>
			state !== null
				? state
				: {
						id: ctx.key.id,
						type: "automation" as const,
						workspace_id: e.workspace_id,
						...(e.creator_session_id === undefined
							? {}
							: { creator_session_id: e.creator_session_id }),
						name: e.name,
						description: e.description,
						agent_id: e.agent_id === "" ? null : e.agent_id,
						agent_version: e.agent_version === 0 ? null : e.agent_version,
						environment_id: e.environment_id === "" ? null : e.environment_id,
						text: e.text,
						schedule: e.schedule,
						...(e.session_inputs === undefined ? {} : { session_inputs: e.session_inputs }),
						metadata: e.metadata,
						...(e.graph === "" ? {} : { graph: e.graph }),
						...(e.polling === "" ? {} : { polling: e.polling, polling_started_at: ctx.at }),
						...(e.platform_triggers === undefined
							? {}
							: { platform_triggers: e.platform_triggers }),
						status: "active" as const,
						pause_reason: null,
						runs: 0,
						started_count: 0,
						skipped_count: 0,
						activation: 0,
						revision: 1,
						upcoming: upcomingAfter(e.schedule, ctx.at),
						last_run_at: null,
						created_at: ctx.at,
						updated_at: ctx.at,
						archived_at: null,
					},
		"automation.paused": (state, e, ctx) =>
			state === null || state.status !== "active"
				? state
				: { ...state, status: "paused" as const, pause_reason: e.reason, updated_at: ctx.at },
		"automation.unpaused": (state, e, ctx) =>
			state === null || state.status !== "paused"
				? state
				: {
						...state,
						status: "active" as const,
						pause_reason: null,
						activation: e.activation,
						...(state.polling === undefined ? {} : { polling_started_at: ctx.at }),
						upcoming: upcomingAfter(state.schedule, ctx.at),
						updated_at: ctx.at,
					},
		"automation.updated": (state, e, ctx) =>
			state === null || state.status === "archived"
				? state
				: {
						...Struct.omit(state, [
							"session_inputs",
							"graph",
							"platform_triggers",
							"polling",
							"polling_started_at",
							"last_poll",
						]),
						...(e.polling === "" ? {} : { polling: e.polling, polling_started_at: ctx.at }),
						...(e.polling === (state.polling ?? "") && state.last_poll !== undefined
							? { last_poll: state.last_poll }
							: {}),
						...(e.session_inputs === "" ? {} : { session_inputs: e.session_inputs }),
						...(e.graph === "" ? {} : { graph: e.graph }),
						...(e.platform_triggers === "" ? {} : { platform_triggers: e.platform_triggers }),
						name: e.name,
						description: e.description,
						agent_id: e.agent_id === "" ? null : e.agent_id,
						agent_version: e.agent_version === 0 ? null : e.agent_version,
						environment_id: e.environment_id === "" ? null : e.environment_id,
						text: e.text === "" ? null : e.text,
						schedule: e.schedule,
						metadata: e.metadata === "" ? state.metadata : e.metadata,
						activation: e.activation,
						revision: e.revision,
						...(e.rescheduled && state.upcoming[0] !== undefined
							? {
									replaced_firing: {
										activation: state.activation,
										scheduled_at: state.upcoming[0],
									},
								}
							: {}),
						upcoming: e.rescheduled ? upcomingAfter(e.schedule, ctx.at) : state.upcoming,
						updated_at: ctx.at,
					},
		"automation.archived": (state, _e, ctx) =>
			state === null || state.status === "archived"
				? state
				: {
						...state,
						status: "archived" as const,
						pause_reason: null,
						archived_at: ctx.at,
						updated_at: ctx.at,
					},
		"automation.fired": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						runs: e.run,
						...(e.delivery_erased === true
							? { delivery_erasure_revision: (state.delivery_erasure_revision ?? 0) + 1 }
							: {}),
						upcoming:
							e.trigger !== "schedule"
								? state.upcoming
								: state.schedule?.type === "once"
									? []
									: upcomingAfter(state.schedule, ctx.at),
						last_run_at: ctx.at,
						...(e.trigger === "schedule" ? { last_scheduled_run_at: ctx.at } : {}),
						updated_at: ctx.at,
					},
		"automation.run_routed": (state) => state,
		"automation.schedule_firing_omitted": (state, e, ctx) =>
			state === null
				? null
				: {
						...state,
						upcoming:
							state.schedule?.type === "once"
								? e.retry_at === undefined
									? []
									: [e.retry_at]
								: upcomingAfter(state.schedule, ctx.at),
					},
		"automation.run_skipped": (state, event) =>
			state === null
				? null
				: withRunUsage({ ...state, skipped_count: state.skipped_count + 1 }, event),
		"automation.poll_settled": (state, e, ctx) =>
			state === null ? null : { ...state, last_poll: { at: ctx.at, problem: e.problem } },
		"automation.run_started": (state, event) =>
			state === null
				? null
				: withRunUsage({ ...state, started_count: state.started_count + 1 }, event),
		"automation.run_failed": withRunUsage,
		"automation.run_completed": withRunUsage,
		"automation.run_cancelled": withRunUsage,
	},
}) {}
