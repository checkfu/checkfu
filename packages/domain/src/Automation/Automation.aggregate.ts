import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import * as Struct from "effect/Struct"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"
import {
	EMPTY_RESOURCE_TIMESTAMPS,
	millisOf,
	resourceTimestampFields,
} from "../ResourceTimestamps.ts"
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
	admitPendingRun,
	canRouteRun,
	claimRunRoute,
	pendingRun,
	settlePendingRun,
} from "./AutomationRunLedger.ts"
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
import { AutomationPaused, PauseAutomation } from "./PauseAutomation.command.ts"
import { AutomationPollCursor, AutomationPollingText } from "./Polling.ts"
import {
	AutomationRunFailed,
	RecordAutomationRunFailed,
} from "./RecordAutomationRunFailed.command.ts"
import {
	AutomationRunStarted,
	RecordAutomationRunStarted,
} from "./RecordAutomationRunStarted.command.ts"
import {
	AutomationRunRouted,
	AutomationRunSkipped,
	AutomationRunCompleted,
	AutomationRunCancelled,
	RouteAutomationRun,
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
import { automationScheduleFields } from "./Schedule.ts"

export const AutomationState = Schema.Struct({
	capacity_id: Schema.optionalKey(AutomationCapacityId),
	status: Schema.Literals(["", "active", "paused", "archived"]),
	runs: NonNegativeInt,
	reported: NonNegativeInt,
	delivery_erasure_revision: Schema.optionalKey(NonNegativeInt),
	routed: Schema.optionalKey(NonNegativeInt),
	pending_runs: Schema.optionalKey(
		Schema.Array(
			Schema.Union([PositiveInt, Schema.Struct({ first: PositiveInt, last: PositiveInt })]),
		),
	),
	routed_runs: Schema.optionalKey(Schema.Array(PositiveInt)),
	firing_window_start: NonNegativeInt,
	firing_window_count: NonNegativeInt,
	last_scheduled_at: NonNegativeInt,
	// Zero means no retry is pending, including in snapshots written before retries.
	schedule_retry_at: Schema.optionalKey(PositiveInt).pipe(
		Schema.decodeTo(
			NonNegativeInt,
			SchemaTransformation.transformOptional({
				decode: Option.orElseSome(() => 0),
				encode: Option.filter((at) => at > 0),
			}),
		),
	),
	activation: NonNegativeInt,
	revision: NonNegativeInt,
	agent_id: Schema.String,
	agent_version: NonNegativeInt,
	environment_id: Schema.String,
	schedule_expression: Schema.String,
	schedule_timezone: Schema.String,
	schedule_once_at: Schema.optionalKey(NonNegativeInt),
	polling: Schema.optionalKey(AutomationPollingText),
	poll_cursor: Schema.optionalKey(Schema.NullOr(AutomationPollCursor)),
	poll_requested_at: Schema.optionalKey(NonNegativeInt),
	poll_settled_at: Schema.optionalKey(NonNegativeInt),
	...resourceTimestampFields,
})
export type AutomationState = typeof AutomationState.Type

export const AUTOMATION_STATE_SCHEMA_VERSION = 2 as const

const AutomationStateV1 = AutomationState.mapFields((fields) => ({
	...Struct.omit(fields, ["firing_window_start", "firing_window_count"]),
	recent_firings: Schema.optionalKey(Schema.Array(NonNegativeInt)),
}))

export const AutomationStateSnapshot = Schema.Union([
	Schema.Struct({
		schema_version: Schema.Literal(AUTOMATION_STATE_SCHEMA_VERSION),
		state: AutomationState,
	}),
	Schema.Struct({ schema_version: Schema.Literal(1), state: AutomationStateV1 }),
]).pipe(
	Schema.decodeTo(
		Schema.toType(AutomationState),
		SchemaTransformation.transform({
			decode: (snapshot) => {
				if (snapshot.schema_version === AUTOMATION_STATE_SCHEMA_VERSION) {
					return snapshot.state
				}
				const { recent_firings = [], ...state } = snapshot.state
				return {
					...state,
					firing_window_start: recent_firings[0] ?? 0,
					firing_window_count: recent_firings.length,
				}
			},
			encode: (state) => ({ schema_version: AUTOMATION_STATE_SCHEMA_VERSION, state }),
		}),
	),
)

type FiringDetails = Pick<
	AutomationFired,
	"incoming_event" | "delivery" | "replay" | "parent" | "platform_origin"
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
	})

export const manualAutomationFired = (
	state: AutomationState,
	automationId: AutomationId,
	details: FiringDetails,
) => fired(automationId, state, "manual", null, details)

const manualRunRefusal = (state: AutomationState, automation_id: AutomationId) => {
	if (state.status === "") {
		return new AutomationNotFound({ automation_id })
	}
	if (state.status === "archived") {
		return new AutomationArchivedError({ automation_id })
	}
	return undefined
}

const admitManualFiring = (
	state: AutomationState,
	automation_id: AutomationId,
	now: number,
	details: FiringDetails,
) => {
	const limit = automationFiringLimit(state, now)
	return limit === null
		? [manualAutomationFired(state, automation_id, details)]
		: new AutomationFiringLimitReached({ automation_id, limit })
}

export class Automation extends Domain.Aggregate("Automation", {
	id: AutomationId,
	state: AutomationStateSnapshot,
	initial: {
		status: "",
		runs: 0,
		reported: 0,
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
		RouteAutomationRun,
		RecordAutomationRunStarted,
		RecordAutomationRunFailed,
	],
	events: [AutomationUpdated],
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
		ReportedNeverExceedsRuns: (s) => s.reported <= s.runs,
		RoutedNeverExceedsRuns: (s) => s.routed === undefined || s.routed <= s.runs,
		RevisedExactlyWhenCreated: (s) =>
			[
				[s.status === "", s.revision === 0].every((ok) => ok),
				[s.status !== "", s.revision > 0].every((ok) => ok),
			].some((ok) => ok),
	},
	transitions: {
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
				"ReplayAutomationRun",
				"FireAutomation",
				"FirePlatformAutomation",
				"SettleAutomationPoll",
				"StartWorkflowChild",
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
				before.schedule_expression !== "" ||
					(before.schedule_once_at ?? 0) === command.scheduled_at,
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
		ARunIsRoutedOnceAndBeforeItIsReported: ({ before, events }) =>
			events.every(
				(event) => event._tag !== "automation.run_routed" || canRouteRun(before, event.run),
			),
		ARoutedFailurePausesOnlyWhenUnrecoverableAtTheCurrentRevision: ({ before, after, command }) => {
			if (command._tag !== "RouteAutomationRun") {
				return true
			}
			if (command.verdict._tag !== "Failed") {
				return after.status === before.status
			}
			return [
				after.status === before.status,
				[
					before.status === "active",
					after.status === "paused",
					command.verdict.unrecoverable,
					command.revision === before.revision,
				].every((ok) => ok),
			].some((ok) => ok)
		},
		AFailedRunPausesOnlyAnActiveAutomation: ({ before, after, command }) =>
			[
				command._tag !== "RecordAutomationRunFailed",
				after.status === before.status,
				[before.status === "active", after.status === "paused"].every((ok) => ok),
			].some((ok) => ok),
		AFailedRunPausesOnlyWhenUnrecoverableAtTheCurrentRevision: ({ before, after, command }) => {
			if (command._tag !== "RecordAutomationRunFailed") {
				return true
			}
			return [
				after.status === before.status,
				[command.unrecoverable, command.revision === before.revision].every((ok) => ok),
			].some((ok) => ok)
		},
	},
	decide: {
		CreateAutomation: (state, { _tag, automation_id, ...creation }, ctx) => {
			if (state.status !== "") {
				return new AutomationAlreadyExists({ automation_id: ctx.id })
			}
			return [
				new AutomationCreated({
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
				new AutomationArchived(
					state.capacity_id === undefined ? {} : { capacity_id: state.capacity_id },
				),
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
			if (state.status !== "active") {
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
				return new AutomationFiringLimitReached({ automation_id: ctx.id, limit })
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
				state.polling === undefined ||
				state.revision !== cmd.revision ||
				state.activation !== cmd.activation ||
				cmd.scheduled_at <= (state.poll_requested_at ?? 0) ||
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
					cursor: state.poll_cursor ?? null,
				}),
			]
		},
		SettleAutomationPoll: (state, cmd, ctx) => {
			if (
				state.status !== "active" ||
				state.revision !== cmd.revision ||
				state.activation !== cmd.activation ||
				state.poll_requested_at !== cmd.scheduled_at ||
				state.poll_settled_at === cmd.scheduled_at
			) {
				return []
			}
			const delivery =
				cmd.problem === null && cmd.cursor !== null && cmd.cursor !== state.poll_cursor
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
					cursor: deferred ? (state.poll_cursor ?? null) : cmd.cursor,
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
		RouteAutomationRun: (state, cmd) => {
			if (!canRouteRun(state, cmd.run)) {
				return []
			}
			if (cmd.verdict._tag === "Agent") {
				return [new AutomationRunRouted({ run: cmd.run, steps: cmd.steps })]
			}
			const {
				_tag,
				automation_id: _automation_id,
				revision: _revision,
				verdict: _verdict,
				...report
			} = cmd
			if (cmd.verdict._tag === "Ended") {
				return [new AutomationRunSkipped(report)]
			}
			if (cmd.verdict._tag === "Cancelled") {
				return [new AutomationRunCancelled(report)]
			}
			if (cmd.verdict._tag === "Completed") {
				const { _tag: _kind, ...completion } = cmd.verdict
				return [new AutomationRunCompleted({ ...report, ...completion })]
			}
			const failed = new AutomationRunFailed({
				...report,
				error: { type: cmd.verdict.error_type, message: cmd.verdict.message },
			})
			return [
				cmd.verdict.unrecoverable,
				state.status === "active",
				cmd.revision === state.revision,
			].every((ok) => ok)
				? [failed, new AutomationPaused({ reason: cmd.verdict.error_type })]
				: [failed]
		},
		RecordAutomationRunStarted: (state, cmd, ctx) => {
			if (!pendingRun(state, cmd.run)) {
				return []
			}
			const { _tag, automation_id: _automation_id, ...report } = cmd
			return [
				new AutomationRunStarted({
					...report,
					session_id: sessionIdOfNextRun(ctx.id, cmd.run - 1),
				}),
			]
		},
		RecordAutomationRunFailed: (state, cmd) => {
			if (!pendingRun(state, cmd.run)) {
				return []
			}
			const {
				_tag,
				automation_id: _automation_id,
				revision,
				error_type,
				message,
				unrecoverable,
				...report
			} = cmd
			const failed = new AutomationRunFailed({
				...report,
				error: { type: error_type, message },
			})
			return [unrecoverable, state.status === "active", revision === state.revision].every(
				(ok) => ok,
			)
				? [failed, new AutomationPaused({ reason: error_type })]
				: [failed]
		},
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
						created_at: millisOf(envelope),
						updated_at: millisOf(envelope),
						archived_at: null,
						status: "active" as const,
						revision: 1,
						...(e.capacity_id === undefined ? {} : { capacity_id: e.capacity_id }),
						...(e.polling === undefined ? {} : { polling: e.polling }),
						agent_id: e.agent_id,
						agent_version: e.agent_version,
						environment_id: e.environment_id,
						...automationScheduleFields(e.schedule),
					}
				: state,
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
			if (![state.status === "active", state.status === "paused"].some((live) => live)) {
				return state
			}
			const { polling, ...current } = state
			return {
				...current,
				updated_at: millisOf(envelope),
				...(e.rescheduled ? { schedule_retry_at: 0 } : {}),
				...(e.polling === undefined ? {} : { polling: e.polling }),
				...(e.polling === polling
					? {}
					: { poll_cursor: null, poll_requested_at: 0, poll_settled_at: 0 }),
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
			...admitPendingRun(state, e.run),
			updated_at: millisOf(envelope),
			...(e.delivery_replay_fenced === true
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
			poll_settled_at: e.scheduled_at,
		}),
		"automation.run_routed": (state, e) => claimRunRoute(state, e.run),
		"automation.run_skipped": (state, e) => settlePendingRun(state, e.run),
		"automation.run_completed": (state, e) => settlePendingRun(state, e.run),
		"automation.run_cancelled": (state, e) => settlePendingRun(state, e.run),
		"automation.run_started": (state, e) => settlePendingRun(state, e.run),
		"automation.run_failed": (state, e) => settlePendingRun(state, e.run),
	},
}) {}
