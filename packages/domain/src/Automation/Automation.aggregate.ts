import * as Domain from "@alchemy.run/domain"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Boolean from "effect/Boolean"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"
import {
	EMPTY_RESOURCE_TIMESTAMPS,
	millisOf,
	resourceTimestampFields,
} from "../ResourceTimestamps.ts"
import { SessionId } from "../Session/Session.id.ts"
import { ArchiveAutomation, AutomationArchived } from "./ArchiveAutomation.command.ts"
import { AutomationId, sessionIdOfNextRun } from "./Automation.id.ts"
import { AutomationCapacityId } from "./AutomationCapacity.id.ts"
import { AutomationArchivedError } from "./AutomationArchived.rejection.ts"
import { AutomationNotFound } from "./AutomationNotFound.rejection.ts"
import {
	AutomationPollRequested,
	AutomationPollSettled,
	RequestAutomationPoll,
	SettleAutomationPoll,
} from "./AutomationPoll.command.ts"
import { NonNegativeInt, PAUSED_MANUALLY, PositiveInt } from "./AutomationTypes.ts"
import {
	AutomationAlreadyExists,
	AutomationCreated,
	CreateAutomation,
} from "./CreateAutomation.command.ts"
import { AutomationScheduleFiringOmitted, FireAutomation } from "./FireAutomation.command.ts"
import {
	AUTOMATION_FIRING_WINDOW_MS,
	automationFiringLimit,
	recordAutomationFiring,
} from "./AutomationFiringLimits.ts"
import type { AutomationFiringLimit } from "./AutomationFiringLimits.ts"
import { AutomationPaused, PauseAutomation } from "./PauseAutomation.command.ts"
import { AutomationPollCursor, AutomationPollingText } from "./Polling.ts"
import { AutomationRunFailed } from "./RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "./RecordAutomationRunStarted.command.ts"
import {
	AutomationRunRouted,
	AutomationRunSkipped,
	AutomationRunCompleted,
	AutomationRunCancelled,
} from "./RouteAutomationRun.command.ts"
import {
	AutomationFired,
	AutomationFiringLimitReached,
	AutomationPlatformTriggerInactive,
	AutomationReplayDeliveryChanged,
	AutomationReplayStartInvalid,
	FirePlatformAutomation,
	ReplayAutomationRun,
	RunAutomation,
} from "./RunAutomation.command.ts"
import { SuspendAutomation } from "./SuspendAutomation.command.ts"
import { AutomationUnpaused, ResumeAutomation } from "./ResumeAutomation.command.ts"
import { AutomationUpdated, AutomationRevisionConflict } from "./UpdateAutomation.command.ts"
import { SessionAutomationReceiptConfirmed } from "./SessionAutomationReceipt.ts"
import { automationScheduleFields } from "./Schedule.ts"

export const AutomationState = Schema.Struct({
	capacity_id: Schema.optionalKey(AutomationCapacityId),
	creator_session_id: Schema.optionalKey(SessionId),
	awaiting_session_receipt: Schema.optionalKey(Schema.Boolean),
	workspace_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WORKSPACE_ID)),
	),
	status: Schema.Literals(["", "active", "paused", "archived"]),
	runs: NonNegativeInt,
	reported: NonNegativeInt,
	reported_out_of_order: Schema.Boolean,
	delivery_erasure_revision: Schema.optionalKey(NonNegativeInt),
	firing_window_start: NonNegativeInt,
	firing_window_count: NonNegativeInt,
	last_scheduled_at: NonNegativeInt,
	// Zero means no retry is pending.
	schedule_retry_at: NonNegativeInt,
	activation: NonNegativeInt,
	revision: NonNegativeInt,
	agent_id: Schema.String,
	agent_version: NonNegativeInt,
	environment_id: Schema.String,
	schedule_expression: Schema.String,
	schedule_timezone: Schema.String,
	// Zero means no one-time schedule.
	schedule_once_at: NonNegativeInt,
	polling: AutomationPollingText,
	poll_cursor: Schema.NullOr(AutomationPollCursor),
	poll_cursor_for: AutomationPollingText,
	poll_requested_at: NonNegativeInt,
	poll_settled_at: NonNegativeInt,
	...resourceTimestampFields,
})
export type AutomationState = typeof AutomationState.Type

export const AUTOMATION_STATE_SCHEMA_VERSION = 3 as const

const ReleasedAutomationState = AutomationState.mapFields(
	({
		awaiting_session_receipt: _awaitingSessionReceipt,
		reported_out_of_order: _reportedOutOfOrder,
		firing_window_start: _firingWindowStart,
		firing_window_count: _firingWindowCount,
		poll_cursor_for: _pollCursorFor,
		...fields
	}) => ({
		...fields,
		pending_runs: Schema.optionalKey(
			Schema.Array(
				Schema.Union([PositiveInt, Schema.Struct({ first: PositiveInt, last: PositiveInt })]),
			),
		),
		recent_firings: Schema.optionalKey(Schema.Array(NonNegativeInt)),
		schedule_retry_at: Schema.optionalKey(PositiveInt),
		schedule_once_at: Schema.optionalKey(fields.schedule_once_at),
		polling: Schema.optionalKey(fields.polling),
		poll_cursor: Schema.optionalKey(fields.poll_cursor),
		poll_requested_at: Schema.optionalKey(fields.poll_requested_at),
		poll_settled_at: Schema.optionalKey(fields.poll_settled_at),
	}),
)

export const AutomationStateSnapshot = Schema.Union([
	Schema.Struct({
		schema_version: Schema.Literal(AUTOMATION_STATE_SCHEMA_VERSION),
		state: AutomationState,
	}),
	Schema.Struct({ schema_version: Schema.Literal(1), state: ReleasedAutomationState }),
]).pipe(
	Schema.decodeTo(
		Schema.toType(AutomationState),
		SchemaTransformation.transform({
			decode: (snapshot) => {
				if (snapshot.schema_version === AUTOMATION_STATE_SCHEMA_VERSION) {
					return snapshot.state
				}
				const { pending_runs, recent_firings = [], ...state } = snapshot.state
				const polling = state.polling ?? ""
				return {
					...state,
					reported_out_of_order: pending_runs !== undefined,
					firing_window_start: recent_firings[0] ?? 0,
					firing_window_count: recent_firings.length,
					schedule_retry_at: state.schedule_retry_at ?? 0,
					schedule_once_at: state.schedule_once_at ?? 0,
					polling,
					poll_cursor: state.poll_cursor ?? null,
					poll_cursor_for: polling,
					poll_requested_at: state.poll_requested_at ?? 0,
					poll_settled_at: state.poll_settled_at ?? 0,
				}
			},
			encode: (state) => ({ schema_version: AUTOMATION_STATE_SCHEMA_VERSION, state }),
		}),
	),
)

const pollCursorOf = (state: AutomationState) =>
	state.poll_cursor_for === state.polling ? state.poll_cursor : null

type FiringDetails = Pick<
	AutomationFired,
	"incoming_event" | "delivery" | "replay" | "recovery" | "parent" | "platform_origin"
>

const fired = (
	automationId: AutomationId,
	state: AutomationState,
	trigger: AutomationFired["trigger"],
	scheduledAt: number | null,
	details: FiringDetails,
) =>
	new AutomationFired({
		...details,
		run: state.runs + 1,
		session_id: sessionIdOfNextRun(automationId, state.runs),
		trigger,
		scheduled_at: scheduledAt,
		stateful_scripts: true,
		stored_outputs: true,
		workflow_metering: true,
	})

export const manualAutomationFired = (
	state: AutomationState,
	automationId: AutomationId,
	details: FiringDetails,
) => fired(automationId, state, "manual", null, details)

export const manualRunRefusal = (state: AutomationState, automation_id: AutomationId) => {
	if (state.status === "" || (state.awaiting_session_receipt ?? false)) {
		return new AutomationNotFound({ automation_id })
	}
	if (state.status === "archived") {
		return new AutomationArchivedError({ automation_id })
	}
	return undefined
}

export const firingLimitReached = (
	state: AutomationState,
	automation_id: AutomationId,
	limit: typeof AutomationFiringLimit.Type,
) =>
	new AutomationFiringLimitReached({
		automation_id,
		limit,
		...(limit === "per_minute"
			? { retry_at: state.firing_window_start + AUTOMATION_FIRING_WINDOW_MS }
			: {}),
	})

const admitManualFiring = (
	state: AutomationState,
	automation_id: AutomationId,
	now: number,
	details: FiringDetails,
) => {
	const limit = automationFiringLimit(state, now)
	return limit === null
		? [manualAutomationFired(state, automation_id, details)]
		: firingLimitReached(state, automation_id, limit)
}

const reportRun = <
	S extends { readonly reported: number; readonly reported_out_of_order: boolean },
>(
	state: S,
	event: { readonly run: number },
): S => ({
	...state,
	reported: state.reported + 1,
	reported_out_of_order: state.reported_out_of_order || event.run !== state.reported + 1,
})

export class Automation extends Domain.Aggregate("Automation", {
	id: AutomationId,
	state: AutomationStateSnapshot,
	initial: {
		workspace_id: "",
		status: "",
		runs: 0,
		reported: 0,
		reported_out_of_order: false,
		last_scheduled_at: 0,
		schedule_retry_at: 0,
		firing_window_start: 0,
		firing_window_count: 0,
		activation: 0,
		revision: 0,
		agent_id: "",
		agent_version: 0,
		environment_id: "",
		schedule_expression: "",
		schedule_timezone: "",
		schedule_once_at: 0,
		polling: "",
		poll_cursor: null,
		poll_cursor_for: "",
		poll_requested_at: 0,
		poll_settled_at: 0,
		...EMPTY_RESOURCE_TIMESTAMPS,
	},
	commands: [
		CreateAutomation,
		PauseAutomation,
		ResumeAutomation,
		ArchiveAutomation,
		RunAutomation,
		ReplayAutomationRun,
		FireAutomation,
		FirePlatformAutomation,
		RequestAutomationPoll,
		SettleAutomationPoll,
		SuspendAutomation,
	],
	events: [
		SessionAutomationReceiptConfirmed,
		AutomationUpdated,
		AutomationRunRouted,
		AutomationRunSkipped,
		AutomationRunCompleted,
		AutomationRunCancelled,
		AutomationRunStarted,
		AutomationRunFailed,
	],
	keyOf: (cmd) => cmd.automation_id,
	invariants: {
		StatusIsKnown: (s) =>
			[s.status === "", s.status === "active", s.status === "paused", s.status === "archived"].some(
				(ok) => ok,
			),
		NothingRunsBeforeCreation: (s) =>
			[
				s.status !== "",
				[s.runs === 0, s.reported === 0, s.last_scheduled_at === 0, s.activation === 0].every(
					(ok) => ok,
				),
			].some((ok) => ok),
		AFollowUpAwaitingItsReceiptHasNotFired: (s) =>
			Boolean.some([!(s.awaiting_session_receipt ?? false), s.runs === 0]),
		ReportedNeverExceedsRuns: (s) => s.reported <= s.runs,
		RevisedExactlyWhenCreated: (s) =>
			[
				[s.status === "", s.workspace_id === "", s.revision === 0].every((ok) => ok),
				[s.status !== "", s.workspace_id !== "", s.revision > 0].every((ok) => ok),
			].some((ok) => ok),
		ADefaultAgentIsAlwaysPinnedToAVersion: (s) => (s.agent_id === "") === (s.agent_version === 0),
	},
	transitions: {
		WorkspaceImmutable: ({ before, after }) =>
			[before.status === "", after.workspace_id === before.workspace_id].some((ok) => ok),
		CreatedAutomationNeverReturnsToUninitialized: ({ before, after }) =>
			[before.status === "", after.status !== ""].some((ok) => ok),
		ArchivedAutomationStaysArchived: ({ before, after }) =>
			[before.status !== "archived", after.status === "archived"].some((ok) => ok),
		ArchivedAutomationNeverFires: ({ before, after }) =>
			[before.status !== "archived", after.runs === before.runs].some((ok) => ok),
		OnlyUnpauseResumesAPausedAutomation: ({ before, after, command }) =>
			[
				before.status !== "paused",
				after.status !== "active",
				command._tag === "ResumeAutomation",
			].some((ok) => ok),
		RunsGrowByOneOrNotAtAll: ({ before, after }) =>
			[after.runs === before.runs, after.runs === before.runs + 1].some((ok) => ok),
		OnlyRunAndFireStartRuns: ({ before, after, command }) =>
			after.runs === before.runs ||
			[
				"RunAutomation",
				"DeliverMcpEvent",
				"FireAuthorizedMcpEvent",
				"ReplayAutomationRun",
				"RecoverFailedAutomationRun",
				"RecoverFailedAutomationBranch",
				"FireAutomation",
				"FirePlatformAutomation",
				"SettleAutomationPoll",
				"StartWorkflowChild",
				"StartParallelWorkflowChild",
			].some((tag) => tag === command._tag),
		ScheduledFiringNeedsAnActiveAutomationAndALaterInstant: ({
			before,
			after,
			command,
			events,
		}) => {
			if (command._tag !== "FireAutomation" || events.length === 0) {
				return true
			}
			return [
				before.status === "active",
				command.activation === before.activation,
				command.scheduled_at > before.last_scheduled_at,
				(command.retry_at ?? 0) === before.schedule_retry_at,
				before.schedule_expression !== "" || before.schedule_once_at === command.scheduled_at,
				after.runs ===
					before.runs + events.filter((event) => event._tag === "automation.fired").length,
				events.every((event) =>
					event._tag === "automation.schedule_firing_omitted" && event.retry_at !== undefined
						? [
								before.schedule_expression === "",
								event.retry_at > Math.max(before.schedule_retry_at, command.scheduled_at),
								after.schedule_retry_at === event.retry_at,
								after.last_scheduled_at === before.last_scheduled_at,
							].every((ok) => ok)
						: after.last_scheduled_at === command.scheduled_at,
				),
			].every((ok) => ok)
		},
		StaleAlarmSuspensionLeavesStatus: ({ before, after, command }) =>
			command._tag !== "SuspendAutomation" ||
			command.expected_activation === undefined ||
			command.expected_activation === before.activation ||
			after.status === before.status,
		OnlyAResumeOrAnUpdateStartsANewActivation: ({ before, after, command, events }) =>
			[
				after.activation === before.activation,
				[
					command._tag === "ResumeAutomation",
					before.status === "paused",
					after.activation === before.activation + 1,
				].every((ok) => ok),
				[
					events.some((event) => event._tag === "automation.updated"),
					before.status === "active",
					after.activation === before.activation + 1,
				].every((ok) => ok),
			].some((ok) => ok),
		EveryResumeStartsANewActivation: ({ before, after, events }) =>
			events.every(
				(event) =>
					event._tag !== "automation.unpaused" || after.activation === before.activation + 1,
			),
		ScheduledInstantNeverGoesBack: ({ before, after }) =>
			after.last_scheduled_at >= before.last_scheduled_at,
		FiredCarriesTheNewRun: ({ after, events }) =>
			events.every((event) => event._tag !== "automation.fired" || event.run === after.runs),
		AtMostOneRunIsReportedPerCommand: ({ before, after }) =>
			[after.reported === before.reported, after.reported === before.reported + 1].some((ok) => ok),
		OnlyCreationOrAnUpdateRevisesIt: ({ before, after, events }) =>
			[
				after.revision === before.revision,
				[before.status === "", after.revision === 1].every((ok) => ok),
				[
					events.some((event) => event._tag === "automation.updated"),
					after.revision === before.revision + 1,
				].every((ok) => ok),
			].some((ok) => ok),
		AnUpdateLeavesRunsAlone: ({ before, after, events }) =>
			events.every((event) => event._tag !== "automation.updated") ||
			[
				after.runs === before.runs,
				after.reported === before.reported,
				after.last_scheduled_at === before.last_scheduled_at,
			].every((ok) => ok),
	},
	decide: {
		CreateAutomation: (state, { _tag, automation_id, workspace_id, ...creation }, ctx) => {
			if (state.status !== "") {
				return new AutomationAlreadyExists({ automation_id: ctx.id })
			}
			return [
				new AutomationCreated({
					workspace_id: workspace_id ?? DEFAULT_WORKSPACE_ID,
					...creation,
					metadata: creation.metadata ?? EMPTY_RESOURCE_METADATA,
				}),
			]
		},
		PauseAutomation: (state, _cmd, ctx) => {
			if (state.status === "") {
				return new AutomationNotFound({ automation_id: ctx.id })
			}
			if (state.status === "archived") {
				return new AutomationArchivedError({ automation_id: ctx.id })
			}
			if (state.status === "paused") {
				return []
			}
			return [new AutomationPaused({ reason: PAUSED_MANUALLY })]
		},
		ResumeAutomation: (state, _cmd, ctx) => {
			if (state.status === "") {
				return new AutomationNotFound({ automation_id: ctx.id })
			}
			if (state.status === "archived") {
				return new AutomationArchivedError({ automation_id: ctx.id })
			}
			if (state.status === "active") {
				return []
			}
			return [new AutomationUnpaused({ activation: state.activation + 1 })]
		},
		ArchiveAutomation: (state, _cmd, ctx) => {
			if (state.status === "") {
				return new AutomationNotFound({ automation_id: ctx.id })
			}
			if (state.status === "archived") {
				return []
			}
			return [
				new AutomationArchived({
					...(state.capacity_id === undefined ? {} : { capacity_id: state.capacity_id }),
					...(state.creator_session_id === undefined
						? {}
						: { creator_session_id: state.creator_session_id }),
				}),
			]
		},
		RunAutomation: (state, cmd, ctx) => {
			const { _tag, automation_id: _automationId, ...details } = cmd
			return (
				manualRunRefusal(state, ctx.id) ??
				admitManualFiring(state, ctx.id, DateTime.toEpochMillis(ctx.now), details)
			)
		},
		ReplayAutomationRun: (state, cmd, ctx) => {
			const {
				_tag,
				automation_id: _automationId,
				expected_revision,
				expected_delivery_erasure_revision,
				replay,
				...details
			} = cmd
			const refusal = manualRunRefusal(state, ctx.id)
			if (refusal !== undefined) {
				return refusal
			}
			if (expected_revision !== state.revision) {
				return new AutomationRevisionConflict({
					automation_id: ctx.id,
					expected_revision,
					current_revision: state.revision,
				})
			}
			if (expected_delivery_erasure_revision !== (state.delivery_erasure_revision ?? 0)) {
				return new AutomationReplayDeliveryChanged({ automation_id: ctx.id })
			}
			if (replay === null) {
				return new AutomationReplayStartInvalid({ automation_id: ctx.id })
			}
			return admitManualFiring(state, ctx.id, DateTime.toEpochMillis(ctx.now), {
				...details,
				replay,
			})
		},
		FirePlatformAutomation: (state, cmd, ctx) => {
			if (state.status !== "active" || (state.awaiting_session_receipt ?? false)) {
				return new AutomationPlatformTriggerInactive({ automation_id: ctx.id })
			}
			if (cmd.expected_revision !== state.revision) {
				return new AutomationRevisionConflict({
					automation_id: ctx.id,
					expected_revision: cmd.expected_revision,
					current_revision: state.revision,
				})
			}
			const limit = automationFiringLimit(state, DateTime.toEpochMillis(ctx.now))
			if (limit !== null) {
				return firingLimitReached(state, ctx.id, limit)
			}
			return [
				fired(ctx.id, state, "platform", null, {
					delivery: cmd.delivery,
					platform_origin: cmd.platform_origin,
				}),
			]
		},
		RequestAutomationPoll: (state, cmd, ctx) => {
			const now = DateTime.toEpochMillis(ctx.now)
			if (
				state.status !== "active" ||
				(state.awaiting_session_receipt ?? false) ||
				state.polling === "" ||
				state.revision !== cmd.revision ||
				state.activation !== cmd.activation ||
				cmd.scheduled_at <= state.poll_requested_at ||
				cmd.scheduled_at > now
			) {
				return []
			}
			return [
				new AutomationPollRequested({
					revision: cmd.revision,
					activation: cmd.activation,
					scheduled_at: cmd.scheduled_at,
					config: state.polling,
					cursor: pollCursorOf(state),
				}),
			]
		},
		SettleAutomationPoll: (state, cmd, ctx) => {
			if (
				state.status !== "active" ||
				(state.awaiting_session_receipt ?? false) ||
				state.revision !== cmd.revision ||
				state.activation !== cmd.activation ||
				state.poll_requested_at !== cmd.scheduled_at ||
				state.poll_settled_at === cmd.scheduled_at
			) {
				return []
			}
			const delivery =
				cmd.problem === null && cmd.cursor !== null && cmd.cursor !== pollCursorOf(state)
					? cmd.delivery
					: undefined
			const deferred =
				delivery !== undefined &&
				automationFiringLimit(state, DateTime.toEpochMillis(ctx.now)) !== null
			return [
				new AutomationPollSettled({
					revision: cmd.revision,
					activation: cmd.activation,
					scheduled_at: cmd.scheduled_at,
					cursor: deferred ? pollCursorOf(state) : cmd.cursor,
					problem: deferred
						? "The automation reached its firing limit. The next poll will retry."
						: cmd.problem,
				}),
				...(delivery === undefined || deferred
					? []
					: [fired(ctx.id, state, "poll", null, { delivery })]),
			]
		},
		FireAutomation: (state, cmd, ctx) => {
			const now = DateTime.toEpochMillis(ctx.now)
			if (
				state.status !== "active" ||
				(state.awaiting_session_receipt ?? false) ||
				(state.schedule_expression === "" && state.schedule_once_at !== cmd.scheduled_at) ||
				cmd.activation !== state.activation ||
				cmd.scheduled_at <= state.last_scheduled_at ||
				(cmd.retry_at ?? 0) !== state.schedule_retry_at ||
				(cmd.retry_at !== undefined && cmd.retry_at > now)
			) {
				return []
			}
			const limit = automationFiringLimit(state, now)
			if (limit !== null) {
				const retry_at = Math.max(now, cmd.scheduled_at) + AUTOMATION_FIRING_WINDOW_MS
				return [
					new AutomationScheduleFiringOmitted({
						scheduled_at: cmd.scheduled_at,
						limit,
						...(state.schedule_expression === "" ? { retry_at } : {}),
					}),
				]
			}
			return [fired(ctx.id, state, "schedule", cmd.scheduled_at, {})]
		},
		SuspendAutomation: (state, cmd) =>
			state.status === "active" &&
			(state.schedule_expression !== "" || !!state.schedule_once_at) &&
			(cmd.expected_activation === undefined || cmd.expected_activation === state.activation)
				? [new AutomationPaused({ reason: cmd.reason })]
				: [],
	},
	reply: {
		RunAutomation: (state) => ({ run: state.runs }),
		ReplayAutomationRun: (state) => ({ run: state.runs }),
	},
	evolve: {
		"automation.created": (state, e, envelope) =>
			state.status === ""
				? {
						...state,
						workspace_id: e.workspace_id,
						created_at: millisOf(envelope),
						updated_at: millisOf(envelope),
						archived_at: null,
						status: "active" as const,
						revision: 1,
						...(e.capacity_id === undefined ? {} : { capacity_id: e.capacity_id }),
						...(e.creator_session_id === undefined
							? {}
							: { creator_session_id: e.creator_session_id }),
						...(e.awaiting_session_receipt === true ? { awaiting_session_receipt: true } : {}),
						polling: e.polling,
						agent_id: e.agent_id,
						agent_version: e.agent_version,
						environment_id: e.environment_id,
						...automationScheduleFields(e.schedule),
					}
				: state,
		"automation.session_receipt_confirmed": (state) => ({
			...state,
			awaiting_session_receipt: false,
		}),
		"automation.paused": (state, _e, envelope) =>
			state.status === "active"
				? { ...state, status: "paused" as const, updated_at: millisOf(envelope) }
				: state,
		"automation.unpaused": (state, e, envelope) =>
			state.status === "paused"
				? {
						...state,
						schedule_retry_at: 0,
						status: "active" as const,
						activation: e.activation,
						updated_at: millisOf(envelope),
					}
				: state,
		"automation.updated": (state, e, envelope) => {
			if (!Boolean.some([state.status === "active", state.status === "paused"])) {
				return state
			}
			return {
				...state,
				updated_at: millisOf(envelope),
				...(e.rescheduled ? { schedule_retry_at: 0 } : {}),
				polling: e.polling,
				revision: e.revision,
				activation: e.activation,
				agent_id: e.agent_id,
				agent_version: e.agent_version,
				environment_id: e.environment_id,
				...automationScheduleFields(e.schedule),
			}
		},
		"automation.archived": (state, _e, envelope) =>
			[state.status === "active", state.status === "paused"].some((live) => live)
				? {
						...state,
						status: "archived" as const,
						updated_at: millisOf(envelope),
						archived_at: millisOf(envelope),
					}
				: state,
		"automation.fired": (state, e, envelope) => ({
			...state,
			runs: e.run,
			updated_at: millisOf(envelope),
			...(e.delivery_erased === true
				? { delivery_erasure_revision: (state.delivery_erasure_revision ?? 0) + 1 }
				: {}),
			...recordAutomationFiring(state, millisOf(envelope)),
			...(e.scheduled_at === null
				? {}
				: { last_scheduled_at: e.scheduled_at, schedule_retry_at: 0 }),
		}),
		"automation.schedule_firing_omitted": (state, e) =>
			e.retry_at === undefined
				? { ...state, last_scheduled_at: e.scheduled_at }
				: { ...state, schedule_retry_at: e.retry_at },
		"automation.poll_requested": (state, e) => ({ ...state, poll_requested_at: e.scheduled_at }),
		"automation.poll_settled": (state, e) => ({
			...state,
			poll_cursor: e.cursor,
			poll_cursor_for: state.polling,
			poll_settled_at: e.scheduled_at,
		}),
		"automation.run_routed": (state) => state,
		"automation.run_skipped": reportRun,
		"automation.run_completed": reportRun,
		"automation.run_cancelled": reportRun,
		"automation.run_started": reportRun,
		"automation.run_failed": reportRun,
	},
}) {}
