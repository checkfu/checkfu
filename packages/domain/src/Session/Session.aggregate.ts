import { AbandonTurn, SessionErrorEvent, TurnAbandoned } from "./AbandonTurn.command.ts"
import * as Domain from "@alchemy.run/domain"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { millisOf, resourceTimestampFields } from "../ResourceTimestamps.ts"
import { StoredWorkspaceId } from "../Workspaces/WorkspaceTypes.ts"
import {
	ArchiveSession,
	FenceSessionAdmission,
	SessionAdmissionFenced,
	SessionArchived,
	SessionDeleted,
	SessionStatusTerminated,
} from "./ArchiveSession.command.ts"
import {
	AgentMessage,
	AgentThinking,
	CommitModelReply,
	SessionStatusIdle,
	SpanModelRequestEnd,
} from "./CommitModelReply.command.ts"
import { ClaimIdempotencyKey, IdempotencyKeyClaimed } from "./ClaimIdempotencyKey.command.ts"
import {
	CreateSession,
	SessionAlreadyExists,
	SessionCreated,
	sessionTagsOf,
} from "./CreateSession.command.ts"
import { FailModelRequest } from "./FailModelRequest.command.ts"
import { InterruptModelRequest } from "./InterruptModelRequest.command.ts"
import {
	PauseTurn,
	PendingToolAnswersChanged,
	TurnAwaiting,
	TurnContinued,
} from "./PauseTurn.command.ts"
import {
	DuplicateModelRequest,
	OutOfOrderModelRequest,
	RecordModelRequestStart,
	SpanModelRequestStart,
} from "./RecordModelRequestStart.command.ts"
import { UserToolConfirmation } from "./ConfirmTool.command.ts"
import { UserCustomToolResult } from "./ReturnCustomToolResult.command.ts"
import { SessionAwaitingAction } from "./SessionAwaitingAction.rejection.ts"
import {
	AgentCustomToolUse,
	AgentMcpToolResult,
	AgentMcpToolUse,
	AgentToolResult,
	AgentToolUse,
	RecordToolCall,
	RecordToolResult,
} from "./RecordToolCall.command.ts"
import { InitialMessagesPending } from "./InitialMessagesPending.rejection.ts"
import { RecordInitialMessage } from "./RecordInitialMessage.command.ts"
import { ReportMcpServerError } from "./ReportMcpServerError.command.ts"
import { SystemMessage } from "./SendSystemMessage.command.ts"
import { SendUserInterrupt, UserInterrupt } from "./SendUserInterrupt.command.ts"
import {
	PendingMessageQueueFull,
	SendUserMessage,
	SessionStatusRunning,
	UserMessage,
} from "./SendUserMessage.command.ts"
import {
	SelectSessionRuntime,
	SessionRuntimeBusy,
	SessionRuntimeSelected,
} from "./SelectSessionRuntime.command.ts"
import { SessionRuntime, sameSessionRuntime } from "./SessionRuntime.ts"
import {
	MarkSessionModelSpendBlocked,
	ModelSpendStopReason,
	SessionModelSpendBlocked,
	SessionModelSpendLimitChanged,
	sessionModelSpendLimitFields,
	sessionModelSpendLimitOf,
} from "./MarkSessionModelSpendBlocked.command.ts"
import { SessionId } from "./Session.id.ts"
import {
	RemoveSessionResource,
	SessionResourceAdded,
	SessionResourceRemoved,
} from "./SessionFiles.command.ts"
import { SessionNotFound } from "./SessionNotFound.rejection.ts"
import { SessionNotRunning } from "./SessionNotRunning.rejection.ts"
import { SessionTerminated } from "./SessionTerminated.rejection.ts"
import {
	MAX_SESSION_INITIAL_EVENTS,
	NO_TOOL_USE_IDS,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
	ToolUseIdsText,
	addToolUseId,
	removeToolUseId,
} from "./SessionTypes.ts"
import type { StopReason, ModelUsage } from "./SessionTypes.ts"
import { StaleTurn } from "./StaleTurn.rejection.ts"
import { SessionToolsBusy, SessionUpdated, UpdateSession } from "./UpdateSession.command.ts"
import { UnknownModelRequest } from "./UnknownModelRequest.rejection.ts"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"

export const SESSION_STATE_SCHEMA_VERSION = 1 as const

const { archived_at: _archived_at, ...liveTimestampFields } = resourceTimestampFields

const Uninitialized = Schema.TaggedStruct("Uninitialized", {})
const AdmissionFenced = Schema.TaggedStruct("AdmissionFenced", {})
const Deleted = Schema.TaggedStruct("Deleted", {})
const Idle = Schema.TaggedStruct("Idle", {
	workspace_id: StoredWorkspaceId,
	turn: NonNegativeInt,
	initial_messages_remaining: Schema.optionalKey(NonNegativeInt),
	...sessionModelSpendLimitFields,
	runtime: Schema.optionalKey(SessionRuntime),
	...liveTimestampFields,
})
const Terminated = Schema.TaggedStruct("Terminated", {
	workspace_id: StoredWorkspaceId,
	archived: Schema.Boolean,
	...resourceTimestampFields,
})
const Running = Schema.TaggedStruct("Running", {
	workspace_id: StoredWorkspaceId,
	turn: PositiveInt,
	open_model_request_id: Schema.NullOr(NonEmptyString),
	model_requests_started: NonNegativeInt,
	pending_user_messages: NonNegativeInt,
	awaiting_calls: NonNegativeInt,
	awaiting_ids: ToolUseIdsText,
	paused: Schema.Boolean,
	asked_calls: NonNegativeInt,
	interrupted: Schema.Boolean,
	model_spend_stop: Schema.optionalKey(ModelSpendStopReason),
	...sessionModelSpendLimitFields,
	runtime: Schema.optionalKey(SessionRuntime),
	...liveTimestampFields,
})

export const SessionState = Schema.Union([
	Uninitialized,
	AdmissionFenced,
	Idle,
	Running,
	Terminated,
	Deleted,
])
export type SessionState = typeof SessionState.Type

export const sessionWasAdmitted = (state: SessionState) =>
	state._tag !== "Uninitialized" && state._tag !== "AdmissionFenced" && state._tag !== "Deleted"

export const SessionStateSnapshot = versionedSnapshot({
	current: SESSION_STATE_SCHEMA_VERSION,
	schema: SessionState,
})

type ActiveState = Extract<SessionState, { readonly _tag: "Idle" | "Running" }>
type RunningState = Extract<SessionState, { readonly _tag: "Running" }>

export const shouldDrainQueue = (pending_user_messages: number, stop_reason: StopReason): boolean =>
	pending_user_messages > 0 &&
	(stop_reason.type === "end_turn" ||
		stop_reason.type === "retries_exhausted" ||
		stop_reason.type === "interrupted")

const runtimeOf = ({ runtime }: ActiveState) => (runtime === undefined ? {} : { runtime })

const timesOf = ({ created_at, updated_at }: ActiveState) => ({ created_at, updated_at })

export const startTurn = (state: ActiveState) =>
	new SessionStatusRunning({ turn: state.turn + 1, ...runtimeOf(state) })

const endTurn = (running: RunningState, stop_reason: StopReason) => {
	const idle = new SessionStatusIdle({
		stop_reason,
		...(stop_reason.type === "interrupted" && (running.interrupted || running.paused)
			? { interrupted_by_user: true as const }
			: {}),
		turn: running.turn,
		event_ids: running.awaiting_ids,
	})
	return shouldDrainQueue(running.pending_user_messages, stop_reason)
		? [idle, startTurn(running)]
		: [idle]
}

const endSession = (state: ActiveState) =>
	new SessionStatusTerminated({
		running_turn: state._tag === "Running" ? state.turn : null,
		...runtimeOf(state),
		event_ids: state._tag === "Running" ? state.awaiting_ids : NO_TOOL_USE_IDS,
	})

const segmentOf = (running: RunningState) =>
	running.open_model_request_id === null && !running.paused
		? running.model_requests_started + 1
		: running.model_requests_started

const abandonTurn = (
	running: RunningState,
	error_type: string,
	message: string,
	model_usage: ModelUsage,
) => {
	const settled = [
		new SessionErrorEvent({
			error: {
				type: error_type,
				message,
				retry_status: { type: "exhausted" },
			},
		}),
		new TurnAbandoned({ turn: running.turn, ...runtimeOf(running) }),
		...endTurn(running, { type: "retries_exhausted" }),
	]
	return running.open_model_request_id === null
		? settled
		: [
				new SpanModelRequestEnd({
					model_request_start_id: running.open_model_request_id,
					model_usage,
					is_error: true,
				}),
				...settled,
			]
}

const requireActive = (
	state: SessionState,
	session_id: SessionId,
): ActiveState | SessionNotFound | SessionTerminated => {
	if (!sessionWasAdmitted(state)) {
		return new SessionNotFound({ session_id })
	}
	if (state._tag === "Terminated") {
		return new SessionTerminated({ session_id })
	}
	return state
}

const requireRunningTurn = (
	state: SessionState,
	session_id: SessionId,
	turn: number,
): RunningState | SessionNotFound | SessionNotRunning | StaleTurn => {
	if (!sessionWasAdmitted(state)) {
		return new SessionNotFound({ session_id })
	}
	if (state._tag !== "Running") {
		return new SessionNotRunning({
			session_id,
			status: state._tag === "Idle" ? "idle" : "terminated",
		})
	}
	if (state.turn !== turn) {
		return new StaleTurn({ session_id, active_turn: state.turn, received_turn: turn })
	}
	return state
}

export const requireOpenModelRequest = (
	state: SessionState,
	sessionId: SessionId,
	turn: number,
	requestId: string,
) => {
	const running = requireRunningTurn(state, sessionId, turn)
	if (running._tag !== "Running" || running.open_model_request_id === requestId) {
		return running
	}
	return new UnknownModelRequest({
		session_id: sessionId,
		model_request_start_id: requestId,
	})
}

export class Session extends Domain.Aggregate("Session", {
	id: SessionId,
	state: SessionStateSnapshot,
	initial: { _tag: "Uninitialized" as const },
	commands: [
		CreateSession,
		SendUserMessage,
		SelectSessionRuntime,
		UpdateSession,
		RemoveSessionResource,
		MarkSessionModelSpendBlocked,
		RecordInitialMessage,
		SendUserInterrupt,
		RecordModelRequestStart,
		RecordToolCall,
		RecordToolResult,
		PauseTurn,
		CommitModelReply,
		FailModelRequest,
		InterruptModelRequest,
		AbandonTurn,
		ReportMcpServerError,
		ArchiveSession,
		FenceSessionAdmission,
		ClaimIdempotencyKey,
	],
	events: [
		AgentCustomToolUse,
		UserToolConfirmation,
		UserCustomToolResult,
		PendingToolAnswersChanged,
		SystemMessage,
		SessionResourceAdded,
		SessionDeleted,
	],
	keyOf: (cmd) => cmd.session_id,
	invariants: {
		RunningTurnIsPositive: (s) => s._tag !== "Running" || s.turn >= 1,
		IdleTurnIsNonNegative: (s) => s._tag !== "Idle" || s.turn >= 0,
		InitialMessagesAreBoundedAndOnlyBeforeTheFirstTurn: (s) =>
			s._tag !== "Idle" ||
			s.initial_messages_remaining === undefined ||
			(s.turn === 0 &&
				s.initial_messages_remaining >= 0 &&
				s.initial_messages_remaining <= MAX_SESSION_INITIAL_EVENTS),
		ModelRequestsStartedNonNegative: (s) => s._tag !== "Running" || s.model_requests_started >= 0,
		PendingUserMessagesWithinBounds: (s) =>
			s._tag !== "Running" || (s.pending_user_messages >= 0 && s.pending_user_messages <= 8),
		OpenModelRequestRequiresStartedCount: (s) =>
			s._tag !== "Running" || s.open_model_request_id === null || s.model_requests_started >= 1,
		APausedTurnHoldsNoModelRequest: (s) =>
			s._tag !== "Running" || !s.paused || s.open_model_request_id === null,
		APausedTurnWaitsOnACall: (s) => s._tag !== "Running" || !s.paused || s.awaiting_calls >= 1,
		APausedTurnAskedWhatItWaitsOn: (s) => s._tag !== "Running" || !s.paused || s.asked_calls >= 1,
		AnInterruptedTurnIsNotPaused: (s) => s._tag !== "Running" || !s.interrupted || !s.paused,
	},
	transitions: {
		OnlyTheCurrentTurnCanRecordASpendBlock: ({ before, after, events }) =>
			events.every(
				(event) =>
					event._tag !== "session.model_spend_blocked" ||
					(before._tag === "Running" &&
						!before.interrupted &&
						before.turn === event.turn &&
						after._tag === "Running" &&
						after.turn === event.turn &&
						after.model_spend_stop === event.reason),
			),
		ChangingTheSpendLimitKeepsTheCurrentTurn: ({ before, after, events }) =>
			!events.some((event) => event._tag === "session.model_spend_limit_changed") ||
			((before._tag === "Idle" || before._tag === "Running") &&
				(after._tag === "Idle" || after._tag === "Running") &&
				after._tag === before._tag &&
				after.turn === before.turn),
		UpdatingTitleOrMetadataKeepsTheSessionState: ({ before, after, events }) =>
			!events.some((event) => event._tag === "session.updated") ||
			(sessionWasAdmitted(before) &&
				after._tag === before._tag &&
				((before._tag !== "Idle" && before._tag !== "Running") ||
					((after._tag === "Idle" || after._tag === "Running") && after.turn === before.turn))),
		OnlyAnIdleSessionChangesRuntime: ({ before, after, events }) =>
			!events.some((event) => event._tag === "session.runtime_selected") ||
			(before._tag === "Idle" && after._tag === "Idle" && before.turn === after.turn),
		RuntimeSelectionAdvancesGeneration: ({ before, after, events }) => {
			const selection = events.find((event) => event._tag === "session.runtime_selected")
			if (selection === undefined) {
				return true
			}
			return (
				before._tag === "Idle" &&
				after._tag === "Idle" &&
				selection.generation === (before.runtime?.generation ?? 0) + 1 &&
				sameSessionRuntime(selection, after.runtime)
			)
		},
		RunningTurnsKeepTheirRuntime: ({ before, after }) =>
			before._tag !== "Running" ||
			after._tag !== "Running" ||
			sameSessionRuntime(before.runtime, after.runtime),
		StartedAndStoppedTurnsNameTheirRuntime: ({ before, after, events }) =>
			events.every((event) => {
				if (event._tag === "session.status_running") {
					return after._tag === "Running" && sameSessionRuntime(event.runtime, after.runtime)
				}
				if (
					event._tag === "user.interrupt" ||
					event._tag === "turn.abandoned" ||
					event._tag === "session.status_terminated"
				) {
					return (
						(before._tag === "Running" || before._tag === "Idle") &&
						sameSessionRuntime(event.runtime, before.runtime)
					)
				}
				return true
			}),

		OnlyTheNextInitialMessageCanAdvanceAdmission: ({ before, command, events }) =>
			command._tag !== "RecordInitialMessage" ||
			events.length === 0 ||
			(before._tag === "Idle" && before.initial_messages_remaining === command.remaining),
		OnlyTheLastInitialMessageStartsTheTurn: ({ before, command, events }) =>
			command._tag !== "RecordInitialMessage" ||
			!events.some((e) => e._tag === "session.status_running") ||
			(before._tag === "Idle" && before.initial_messages_remaining === 1),
		FencingClosesAnUninitializedSessionBeforeItCanAdmit: ({ before, after, command }) =>
			command._tag !== "FenceSessionAdmission" ||
			before._tag !== "Uninitialized" ||
			after._tag === "AdmissionFenced",
		FencedAdmissionStaysClosed: ({ before, after }) =>
			before._tag !== "AdmissionFenced" || after._tag === "AdmissionFenced",
		TerminatedSessionStaysTerminated: ({ before, after }) =>
			before._tag !== "Terminated" || after._tag === "Terminated",
		ArchivedSessionStaysArchived: ({ before, after }) =>
			before._tag !== "Terminated" ||
			!before.archived ||
			(after._tag === "Terminated" && after.archived),
		AdmittedSessionStaysAdmitted: ({ before, after }) =>
			!sessionWasAdmitted(before) || sessionWasAdmitted(after),
		TurnNeverDecreases: ({ before, after }) =>
			(before._tag !== "Idle" && before._tag !== "Running") ||
			(after._tag !== "Idle" && after._tag !== "Running") ||
			after.turn >= before.turn,
		TurnAdvancesByAtMostOne: ({ before, after }) =>
			(before._tag !== "Idle" && before._tag !== "Running") ||
			(after._tag !== "Idle" && after._tag !== "Running") ||
			after.turn <= before.turn + 1,
		ModelRequestsStartedNeverDecreasesWithinTurn: ({ before, after }) =>
			before._tag !== "Running" ||
			after._tag !== "Running" ||
			after.turn !== before.turn ||
			after.model_requests_started >= before.model_requests_started,
		ModelRequestsStartedGrowsByAtMostOneWithinTurn: ({ before, after }) =>
			before._tag !== "Running" ||
			after._tag !== "Running" ||
			after.turn !== before.turn ||
			after.model_requests_started <= before.model_requests_started + 1,
		PendingUserMessagesGrowsByAtMostOneWithinTurn: ({ before, after }) =>
			before._tag !== "Running" ||
			after._tag !== "Running" ||
			after.turn !== before.turn ||
			after.pending_user_messages <= before.pending_user_messages + 1,
		OnlySendUserMessageAddsPendingMessages: ({ before, after, command }) =>
			before._tag !== "Running" ||
			after._tag !== "Running" ||
			after.turn !== before.turn ||
			after.pending_user_messages <= before.pending_user_messages ||
			command._tag === "SendUserMessage",
		OnlyArchiveSessionSetsArchivedFlag: ({ before, after, command }) =>
			after._tag !== "Terminated" ||
			!after.archived ||
			(before._tag === "Terminated" && before.archived) ||
			command._tag === "ArchiveSession",
		IdleSessionStartsTheNextTurn: ({ before, after }) =>
			before._tag !== "Idle" || after._tag !== "Running" || after.turn === before.turn + 1,
		StatusRunningCarriesStartedTurn: ({ after, events }) =>
			events.every(
				(event) =>
					event._tag !== "session.status_running" ||
					(after._tag === "Running" && event.turn === after.turn),
			),
		StatusIdleCarriesEndedTurn: ({ before, after, events }) =>
			events.every(
				(event) =>
					event._tag !== "session.status_idle" ||
					(before._tag === "Running" &&
						event.turn === before.turn &&
						(after._tag === "Idle" || after._tag === "Running")),
			),
		AbandonedTurnEnds: ({ before, after, events }) =>
			events.every(
				(event) =>
					event._tag !== "turn.abandoned" ||
					(before._tag === "Running" &&
						event.turn === before.turn &&
						(after._tag === "Idle" ||
							(after._tag === "Running" && after.turn === before.turn + 1))),
			),
		ASpendBlockOverridesTheReply: ({ before, command, events }) =>
			command._tag !== "CommitModelReply" ||
			before._tag !== "Running" ||
			before.interrupted ||
			before.model_spend_stop === undefined ||
			events.length === 0 ||
			(!events.some((event) => event._tag === "agent.message" || event._tag === "agent.thinking") &&
				events.some(
					(event) => event._tag === "span.model_request_end" && event.is_error === true,
				) &&
				events.some(
					(event) =>
						event._tag === "session.status_idle" &&
						event.stop_reason.type === before.model_spend_stop,
				)),
		ATruncatedReplyKeepsItsStopReasonAndFlag: ({ before, command, events }) =>
			command._tag !== "CommitModelReply" ||
			command.truncated !== true ||
			events.length === 0 ||
			(before._tag === "Running" && before.model_spend_stop !== undefined && !before.interrupted) ||
			(events.some((event) => event._tag === "agent.message" && event.truncated === true) &&
				events.some(
					(event) =>
						event._tag === "session.status_idle" &&
						event.stop_reason.type === command.stop_reason.type,
				)),
		AgentMessageEndsTheTurn: ({ before, after, events }) =>
			events.every(
				(event) =>
					event._tag !== "agent.message" ||
					(before._tag === "Running" &&
						(after._tag === "Idle" ||
							(after._tag === "Running" && after.turn === before.turn + 1))),
			),
		OpenModelRequestClosedBeforeLeavingRunning: ({ before, after, events }) => {
			if (
				before._tag !== "Running" ||
				before.open_model_request_id === null ||
				(after._tag === "Running" && after.turn === before.turn)
			) {
				return true
			}
			const endIndex = events.findIndex(
				(event) =>
					event._tag === "span.model_request_end" &&
					event.model_request_start_id === before.open_model_request_id,
			)
			const leaveIndex = events.findIndex(
				(event) =>
					event._tag === "session.status_idle" || event._tag === "session.status_terminated",
			)
			return endIndex >= 0 && (leaveIndex < 0 || endIndex < leaveIndex)
		},
		OnlyAPauseMakesATurnWait: ({ before, after, events }) =>
			after._tag !== "Running" ||
			!after.paused ||
			(before._tag === "Running" && before.turn === after.turn && before.paused) ||
			events.some((event) => event._tag === "turn.awaiting"),
		APausedTurnTakesNoUserMessage: ({ before, events }) =>
			before._tag !== "Running" ||
			!before.paused ||
			events.every((event) => event._tag !== "user.message"),
		APausedTurnIsNotAbandoned: ({ before, events }) =>
			before._tag !== "Running" ||
			!before.paused ||
			events.every((event) => event._tag !== "turn.abandoned"),
		APauseKeepsTheTurn: ({ before, after, events }) =>
			events.every(
				(event) =>
					event._tag !== "turn.awaiting" ||
					(before._tag === "Running" &&
						after._tag === "Running" &&
						after.turn === before.turn &&
						after.paused),
			),
		AContinuationKeepsTheTurn: ({ before, after, events }) =>
			events.every(
				(event) =>
					event._tag !== "turn.continued" ||
					(before._tag === "Running" &&
						after._tag === "Running" &&
						after.turn === before.turn &&
						!after.paused),
			),
		APausedTurnGoesOnOnceAnswered: ({ before, after, events }) =>
			before._tag !== "Running" ||
			!before.paused ||
			after._tag !== "Running" ||
			after.turn !== before.turn ||
			after.awaiting_calls >= 1 ||
			(!after.paused && events.some((event) => event._tag === "turn.continued")),
		AnInterruptEndsAPausedTurn: ({ before, after, command }) =>
			before._tag !== "Running" ||
			!before.paused ||
			command._tag !== "SendUserInterrupt" ||
			after._tag === "Idle" ||
			(after._tag === "Running" && after.turn === before.turn + 1),
		AUserInterruptMarksItsSettledTurn: ({ before, events }) =>
			events.every(
				(event) =>
					event._tag !== "session.status_idle" ||
					(event.interrupted_by_user === true) ===
						(event.stop_reason.type === "interrupted" &&
							before._tag === "Running" &&
							(before.interrupted || events.some((entry) => entry._tag === "user.interrupt"))),
			),
		AnInterruptedTurnNeitherWaitsNorGoesOn: ({ before, events }) =>
			before._tag !== "Running" ||
			!before.interrupted ||
			events.every((event) => event._tag !== "turn.awaiting" && event._tag !== "turn.continued"),
		AnInterruptedTurnStaysInterrupted: ({ before, after }) =>
			before._tag !== "Running" ||
			!before.interrupted ||
			after._tag !== "Running" ||
			after.turn !== before.turn ||
			after.interrupted,
		AWorkerCommandRecordsOnlyForTheRunningTurn: ({ before, command, events }) =>
			(command._tag !== "RecordModelRequestStart" &&
				command._tag !== "RecordToolCall" &&
				command._tag !== "RecordToolResult" &&
				command._tag !== "PauseTurn" &&
				command._tag !== "CommitModelReply" &&
				command._tag !== "FailModelRequest" &&
				command._tag !== "InterruptModelRequest" &&
				command._tag !== "AbandonTurn") ||
			events.length === 0 ||
			(before._tag === "Running" && before.turn === command.turn),
		AUserMessageWaitsForTheInitialMessages: ({ before, command, events }) =>
			command._tag !== "SendUserMessage" ||
			events.length === 0 ||
			before._tag !== "Idle" ||
			!before.initial_messages_remaining,
		ADeadlineAbandonsOnlyItsOwnSegment: ({ before, command, events }) =>
			command._tag !== "AbandonTurn" ||
			before._tag !== "Running" ||
			events.length === 0 ||
			command.segment ===
				(before.open_model_request_id === null && !before.paused
					? before.model_requests_started + 1
					: before.model_requests_started),
		AnEndedTurnStartsTheQueuedOne: ({ before, after, events }) =>
			before._tag !== "Running" ||
			before.pending_user_messages === 0 ||
			after._tag !== "Idle" ||
			events.every(
				(event) =>
					event._tag !== "session.status_idle" ||
					(event.stop_reason.type !== "end_turn" &&
						event.stop_reason.type !== "retries_exhausted" &&
						event.stop_reason.type !== "interrupted"),
			),
		AStopNamesTheUnansweredCalls: ({ before, events }) =>
			events.every(
				(event) =>
					(event._tag !== "session.status_idle" && event._tag !== "session.status_terminated") ||
					event.event_ids === (before._tag === "Running" ? before.awaiting_ids : NO_TOOL_USE_IDS),
			),
		WorkspaceImmutable: ({ before, after }) =>
			!sessionWasAdmitted(before) ||
			!sessionWasAdmitted(after) ||
			before.workspace_id === after.workspace_id,
	},
	decide: {
		CreateSession: (state, cmd, ctx) =>
			state._tag !== "Uninitialized"
				? new SessionAlreadyExists({ session_id: ctx.id })
				: [
						new SessionCreated({
							workspace_id: cmd.workspace_id ?? DEFAULT_WORKSPACE_ID,
							agent_id: cmd.agent_id,
							agent_version: cmd.agent_version,
							environment_id: cmd.environment_id,
							title: cmd.title,
							resources: [],
							...sessionTagsOf(cmd),
							...sessionModelSpendLimitOf(cmd),
						}),
					],

		RecordInitialMessage: (state, cmd) => {
			if (state._tag !== "Idle" || state.initial_messages_remaining !== cmd.remaining) {
				return []
			}
			const message = new UserMessage({
				initial: true,
				content: cmd.content,
				...(cmd.images === undefined ? {} : { images: cmd.images }),
			})
			return cmd.remaining === 1 ? [message, startTurn(state)] : [message]
		},

		SendUserMessage: (state, cmd, ctx) => {
			const active = requireActive(state, ctx.id)
			if (active._tag !== "Idle" && active._tag !== "Running") {
				return active
			}
			if (active._tag === "Idle" && (active.initial_messages_remaining ?? 0) > 0) {
				return new InitialMessagesPending({ session_id: ctx.id })
			}
			if (active._tag === "Running" && active.paused) {
				return new SessionAwaitingAction({ session_id: ctx.id })
			}
			if (active._tag === "Running" && active.pending_user_messages >= 8) {
				return new PendingMessageQueueFull({ session_id: ctx.id, limit: 8 })
			}
			const message = new UserMessage({
				content: cmd.content,
				...(cmd.images === undefined ? {} : { images: cmd.images }),
			})
			return active._tag === "Running" ? [message] : [message, startTurn(active)]
		},

		MarkSessionModelSpendBlocked: (state, { turn, reason }) =>
			state._tag !== "Running" ||
			state.turn !== turn ||
			state.interrupted ||
			state.model_spend_stop !== undefined
				? []
				: [new SessionModelSpendBlocked({ turn, reason })],
		UpdateSession: (state, { changes }, ctx) => {
			if (!sessionWasAdmitted(state)) {
				return new SessionNotFound({ session_id: ctx.id })
			}
			if (
				state._tag === "Terminated" &&
				(state.archived ||
					changes.configuration !== undefined ||
					changes.model_spend_limit_micro_usd !== undefined)
			) {
				return new SessionTerminated({ session_id: ctx.id })
			}
			if (changes.configuration !== undefined) {
				if (state._tag === "Running") {
					return new SessionToolsBusy({ session_id: ctx.id })
				}
				if (state._tag === "Idle" && (state.initial_messages_remaining ?? 0) > 0) {
					return new InitialMessagesPending({ session_id: ctx.id })
				}
			}
			const limit = changes.model_spend_limit_micro_usd
			const limitChanged =
				limit !== undefined &&
				(state._tag === "Idle" || state._tag === "Running") &&
				(state.model_spend_limit_micro_usd ?? null) !== limit
			return [
				...(changes.title === undefined &&
				changes.metadata === undefined &&
				changes.configuration === undefined
					? []
					: [
							new SessionUpdated({
								...(changes.title === undefined ? {} : { title: changes.title }),
								...(changes.metadata === undefined ? {} : { metadata: changes.metadata }),
								...(changes.configuration === undefined
									? {}
									: { configuration: changes.configuration }),
							}),
						]),
				...(limitChanged ? [new SessionModelSpendLimitChanged({ limit_micro_usd: limit })] : []),
			]
		},
		RemoveSessionResource: (state, { resource_id }, ctx) => {
			const active = requireActive(state, ctx.id)
			return active._tag === "Idle" || active._tag === "Running"
				? [new SessionResourceRemoved({ resource_id })]
				: active
		},
		SelectSessionRuntime: (state, command, ctx) => {
			const active = requireActive(state, ctx.id)
			if (active._tag !== "Idle" && active._tag !== "Running") {
				return active
			}
			if (active._tag === "Running") {
				return new SessionRuntimeBusy({ session_id: ctx.id })
			}
			if ((active.initial_messages_remaining ?? 0) > 0) {
				return new InitialMessagesPending({ session_id: ctx.id })
			}
			const { harness, model } = command
			if (active.runtime?.harness === harness && active.runtime.model.id === model.id) {
				return []
			}
			return [
				new SessionRuntimeSelected({
					harness,
					model,
					generation: (active.runtime?.generation ?? 0) + 1,
				}),
			]
		},

		SendUserInterrupt: (state, cmd, ctx) => {
			const active = requireActive(state, ctx.id)
			if (active._tag !== "Idle" && active._tag !== "Running") {
				return active
			}
			if (active._tag !== "Running") {
				return new SessionNotRunning({ session_id: ctx.id, status: "idle" })
			}
			if (cmd.expected_turn !== undefined && cmd.expected_turn !== active.turn) {
				return new StaleTurn({
					session_id: ctx.id,
					active_turn: active.turn,
					received_turn: cmd.expected_turn,
				})
			}
			const segment = segmentOf(active)
			const interrupt = new UserInterrupt({ turn: active.turn, segment, ...runtimeOf(active) })
			return active.paused ? [interrupt, ...endTurn(active, { type: "interrupted" })] : [interrupt]
		},

		RecordModelRequestStart: (state, cmd, ctx) => {
			const running = requireRunningTurn(state, ctx.id, cmd.turn)
			if (running._tag !== "Running") {
				return running
			}
			if (
				running.open_model_request_id !== null ||
				cmd.request_seq <= running.model_requests_started
			) {
				return new DuplicateModelRequest({
					session_id: ctx.id,
					model_request_start_id: cmd.model_request_start_id,
					open_model_request_id: running.open_model_request_id,
					model_requests_started: running.model_requests_started,
				})
			}
			if (cmd.request_seq !== running.model_requests_started + 1 || running.paused) {
				return new OutOfOrderModelRequest({
					session_id: ctx.id,
					expected_request_seq: running.model_requests_started + 1,
					received_request_seq: cmd.request_seq,
				})
			}
			return [new SpanModelRequestStart({ model_request_start_id: cmd.model_request_start_id })]
		},

		RecordToolCall: (state, cmd, ctx) => {
			const running = requireOpenModelRequest(state, ctx.id, cmd.turn, cmd.model_request_start_id)
			if (running._tag !== "Running") {
				return running
			}
			const { call } = cmd
			const subagent = call.subagent_id === undefined ? {} : { subagent_id: call.subagent_id }
			const use = {
				tool_use_id: call.tool_use_id,
				name: call.name,
				input: call.input,
				...(call.input_truncated === true ? { truncated: true as const } : {}),
				...subagent,
			}
			const result = {
				tool_use_id: call.tool_use_id,
				content: call.content,
				is_error: call.is_error,
				...(call.result_truncated === true ? { truncated: true as const } : {}),
				...(call.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(call.rejected === undefined ? {} : { rejected: call.rejected }),
				...subagent,
			}
			return call.mcp_server_name === undefined
				? [
						new AgentToolUse({
							...use,
							...(call.tool_kind === undefined ? {} : { tool_kind: call.tool_kind }),
						}),
						new AgentToolResult(result),
					]
				: [
						new AgentMcpToolUse({
							...use,
							mcp_server_name: call.mcp_server_name,
							...(call.evaluated_permission === undefined
								? {}
								: { evaluated_permission: call.evaluated_permission }),
							...call.display,
						}),
						new AgentMcpToolResult(result),
					]
		},

		RecordToolResult: (state, cmd, ctx) => {
			const running = requireOpenModelRequest(state, ctx.id, cmd.turn, cmd.model_request_start_id)
			if (running._tag !== "Running") {
				return running
			}
			if (cmd.result.mcp !== true) {
				return []
			}
			const result = {
				tool_use_id: cmd.result.tool_use_id,
				content: cmd.result.content,
				is_error: cmd.result.is_error,
				...(cmd.result.truncated === true ? { truncated: true as const } : {}),
				...(cmd.result.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(cmd.result.rejected === undefined ? {} : { rejected: cmd.result.rejected }),
				...(cmd.result.subagent_id === undefined ? {} : { subagent_id: cmd.result.subagent_id }),
			}
			return [new AgentMcpToolResult(result)]
		},

		PauseTurn: (state, cmd, ctx) => {
			const running = requireRunningTurn(state, ctx.id, cmd.turn)
			if (running._tag !== "Running") {
				return running
			}
			if (
				running.open_model_request_id !== cmd.model_request_start_id ||
				running.model_requests_started !== cmd.request_seq
			) {
				return new UnknownModelRequest({
					session_id: ctx.id,
					model_request_start_id: cmd.model_request_start_id,
				})
			}
			const end = new SpanModelRequestEnd({
				model_request_start_id: cmd.model_request_start_id,
				model_usage: cmd.model_usage,
				is_error: false,
			})
			const failed = new SpanModelRequestEnd({
				model_request_start_id: cmd.model_request_start_id,
				model_usage: cmd.model_usage,
				is_error: true,
			})
			if (running.interrupted) {
				return [failed, ...endTurn(running, { type: "interrupted" })]
			}
			if (running.model_spend_stop !== undefined) {
				return [failed, ...endTurn(running, { type: running.model_spend_stop })]
			}
			if (running.asked_calls === 0) {
				return [
					failed,
					new SessionErrorEvent({
						error: {
							type: "harness_paused_without_calls",
							message: "The harness paused a turn that asked for no answer.",
							retry_status: { type: "exhausted" },
						},
					}),
					...endTurn(running, { type: "retries_exhausted" }),
				]
			}
			if (running.awaiting_calls === 0) {
				return [end, new TurnContinued({ turn: running.turn, segment: cmd.request_seq + 1 })]
			}
			return [
				end,
				new TurnAwaiting({ turn: running.turn }),
				new SessionStatusIdle({
					stop_reason: { type: "requires_action" },
					turn: running.turn,
					event_ids: running.awaiting_ids,
				}),
			]
		},

		CommitModelReply: (state, cmd, ctx) => {
			const running = requireRunningTurn(state, ctx.id, cmd.turn)
			if (running._tag !== "Running") {
				return running
			}
			if (
				running.open_model_request_id !== cmd.model_request_start_id ||
				running.model_requests_started !== cmd.request_seq
			) {
				return new UnknownModelRequest({
					session_id: ctx.id,
					model_request_start_id: cmd.model_request_start_id,
				})
			}
			const spendStop = running.interrupted ? undefined : running.model_spend_stop
			const end = new SpanModelRequestEnd({
				model_request_start_id: cmd.model_request_start_id,
				model_usage: cmd.model_usage,
				is_error: spendStop !== undefined,
			})
			if (spendStop !== undefined) {
				return [end, ...endTurn(running, { type: spendStop })]
			}
			const preview =
				cmd.response_started_at === undefined
					? {}
					: { preview_origin: { turn: cmd.turn, started_at: cmd.response_started_at } }
			const msg = new AgentMessage({
				...preview,
				content: cmd.content,
				...(cmd.truncated === true ? { truncated: true as const } : {}),
			})
			const settled = endTurn(running, cmd.stop_reason)
			if (cmd.thinking !== null) {
				return [new AgentThinking({ ...preview, thinking: cmd.thinking }), msg, end, ...settled]
			}
			return [msg, end, ...settled]
		},

		FailModelRequest: (state, cmd, ctx) => {
			const running = requireRunningTurn(state, ctx.id, cmd.turn)
			if (running._tag !== "Running") {
				return running
			}
			if (
				running.open_model_request_id !== cmd.model_request_start_id ||
				running.model_requests_started !== cmd.request_seq
			) {
				return new UnknownModelRequest({
					session_id: ctx.id,
					model_request_start_id: cmd.model_request_start_id,
				})
			}
			const end = new SpanModelRequestEnd({
				model_request_start_id: cmd.model_request_start_id,
				model_usage: cmd.model_usage,
				is_error: true,
			})
			if (running.model_spend_stop !== undefined && !running.interrupted) {
				return [end, ...endTurn(running, { type: running.model_spend_stop })]
			}
			if (cmd.disposition === "abandoned") {
				return abandonTurn(running, cmd.error_type, cmd.message, cmd.model_usage)
			}
			const errorEvent = new SessionErrorEvent({
				error: {
					type: cmd.error_type,
					message: cmd.message,
					retry_status: { type: cmd.disposition },
				},
			})
			if (cmd.disposition === "terminal") {
				return [end, errorEvent, endSession(running)]
			}
			return [end, errorEvent, ...endTurn(running, { type: "retries_exhausted" })]
		},

		InterruptModelRequest: (state, cmd, ctx) => {
			const running = requireRunningTurn(state, ctx.id, cmd.turn)
			if (running._tag !== "Running") {
				return running
			}
			if (
				running.open_model_request_id !== cmd.model_request_start_id ||
				running.model_requests_started !== cmd.request_seq
			) {
				return new UnknownModelRequest({
					session_id: ctx.id,
					model_request_start_id: cmd.model_request_start_id,
				})
			}
			const end = new SpanModelRequestEnd({
				model_request_start_id: cmd.model_request_start_id,
				model_usage: cmd.model_usage,
				is_error: true,
			})
			return [end, ...endTurn(running, { type: "interrupted" })]
		},

		ReportMcpServerError: (state, cmd, ctx) => {
			const running = requireRunningTurn(state, ctx.id, cmd.turn)
			if (running._tag !== "Running") {
				return running
			}
			return [
				new SessionErrorEvent({
					error: {
						type: cmd.error_type,
						message: cmd.message,
						retry_status: { type: "retrying" },
						mcp_server_name: cmd.mcp_server_name,
					},
				}),
			]
		},

		AbandonTurn: (state, cmd) => {
			if (
				state._tag !== "Running" ||
				state.turn !== cmd.turn ||
				state.paused ||
				segmentOf(state) !== cmd.segment
			) {
				return []
			}
			return abandonTurn(state, cmd.error_type, cmd.message, { input_tokens: 0, output_tokens: 0 })
		},

		FenceSessionAdmission: (state) =>
			state._tag === "Uninitialized" ? [new SessionAdmissionFenced()] : [],

		ArchiveSession: (state, _cmd, ctx) => {
			if (!sessionWasAdmitted(state)) {
				return new SessionNotFound({ session_id: ctx.id })
			}
			if (state._tag === "Terminated") {
				return state.archived ? [] : [new SessionArchived()]
			}
			if (state._tag === "Running" && state.open_model_request_id !== null) {
				return [
					new SpanModelRequestEnd({
						model_request_start_id: state.open_model_request_id,
						model_usage: { input_tokens: 0, output_tokens: 0 },
						is_error: true,
					}),
					endSession(state),
					new SessionArchived(),
				]
			}
			return [endSession(state), new SessionArchived()]
		},

		ClaimIdempotencyKey: (state, cmd, ctx) =>
			!sessionWasAdmitted(state)
				? new SessionNotFound({ session_id: ctx.id })
				: [new IdempotencyKeyClaimed({ fingerprint: cmd.fingerprint })],
	},
	evolve: {
		"session.admission_fenced": (state) =>
			state._tag === "Uninitialized" ? { _tag: "AdmissionFenced" as const } : state,
		"session.created": (state, e, envelope) =>
			state._tag === "Uninitialized"
				? {
						_tag: "Idle" as const,
						workspace_id: e.workspace_id,
						turn: 0,
						created_at: millisOf(envelope),
						updated_at: millisOf(envelope),
						...sessionModelSpendLimitOf(e),
						...(e.initial_messages === undefined
							? {}
							: { initial_messages_remaining: e.initial_messages.count }),
					}
				: state,
		"user.message": (state, e, envelope) => {
			if (
				state._tag === "Idle" &&
				e.initial === true &&
				(state.initial_messages_remaining ?? 0) > 0
			) {
				return {
					...state,
					initial_messages_remaining: (state.initial_messages_remaining ?? 0) - 1,
					updated_at: millisOf(envelope),
				}
			}
			return state._tag === "Running"
				? {
						...state,
						pending_user_messages:
							state.pending_user_messages < 8 ? state.pending_user_messages + 1 : 8,
						updated_at: millisOf(envelope),
					}
				: state
		},
		"system.message": (state) => state,
		"session.model_spend_blocked": (state, { turn, reason }) =>
			state._tag === "Running" && state.turn === turn
				? { ...state, model_spend_stop: reason }
				: state,
		"session.model_spend_limit_changed": (state, { limit_micro_usd }, envelope) => {
			if (state._tag !== "Idle" && state._tag !== "Running") {
				return state
			}
			const { model_spend_limit_micro_usd: _previous, ...rest } = state
			const updated_at = millisOf(envelope)
			return limit_micro_usd === null
				? { ...rest, updated_at }
				: { ...rest, model_spend_limit_micro_usd: limit_micro_usd, updated_at }
		},
		"session.updated": (state, _e, envelope) =>
			state._tag === "Idle" || state._tag === "Running" || state._tag === "Terminated"
				? { ...state, updated_at: millisOf(envelope) }
				: state,
		"session.resource_added": (state, _e, envelope) =>
			state._tag === "Idle" || state._tag === "Running"
				? { ...state, updated_at: millisOf(envelope) }
				: state,
		"session.resource_removed": (state, _e, envelope) =>
			state._tag === "Idle" || state._tag === "Running"
				? { ...state, updated_at: millisOf(envelope) }
				: state,
		"session.runtime_selected": (state, { harness, model, generation }, envelope) =>
			state._tag === "Idle"
				? { ...state, runtime: { harness, model, generation }, updated_at: millisOf(envelope) }
				: state,
		"user.interrupt": (state, _e, envelope) =>
			state._tag === "Running"
				? { ...state, interrupted: true, updated_at: millisOf(envelope) }
				: state,
		"user.tool_confirmation": (state, e, envelope) =>
			state._tag === "Running" && state.awaiting_calls > 0
				? {
						...state,
						awaiting_calls: state.awaiting_calls - 1,
						awaiting_ids: removeToolUseId(state.awaiting_ids, e.tool_use_id),
						updated_at: millisOf(envelope),
					}
				: state,
		"user.custom_tool_result": (state, e, envelope) =>
			state._tag === "Running" && state.awaiting_calls > 0
				? {
						...state,
						awaiting_calls: state.awaiting_calls - 1,
						awaiting_ids: removeToolUseId(state.awaiting_ids, e.custom_tool_use_id),
						updated_at: millisOf(envelope),
					}
				: state,
		"turn.pending_tool_answers_changed": (state) => state,
		"turn.awaiting": (state, e) =>
			state._tag === "Running" && state.turn === e.turn ? { ...state, paused: true } : state,
		"turn.continued": (state, e) =>
			state._tag === "Running" && state.turn === e.turn
				? { ...state, paused: false, asked_calls: 0 }
				: state,
		"session.status_running": (state, e, envelope) =>
			state._tag === "Idle"
				? {
						_tag: "Running" as const,
						workspace_id: state.workspace_id,
						turn: e.turn,
						...runtimeOf(state),
						...sessionModelSpendLimitOf(state),
						open_model_request_id: null,
						model_requests_started: 0,
						pending_user_messages: 0,
						awaiting_calls: 0,
						awaiting_ids: NO_TOOL_USE_IDS,
						paused: false,
						asked_calls: 0,
						interrupted: false,
						...timesOf(state),
						updated_at: millisOf(envelope),
					}
				: state,
		"span.model_request_start": (state, e, envelope) =>
			state._tag === "Running"
				? {
						...state,
						open_model_request_id: e.model_request_start_id,
						model_requests_started: state.model_requests_started + 1,
						updated_at: millisOf(envelope),
					}
				: state,
		"agent.tool_use": (state) => state,
		"agent.tool_result": (state) => state,
		"agent.mcp_tool_use": (state, e, envelope) =>
			state._tag === "Running" && e.evaluated_permission === "ask"
				? {
						...state,
						awaiting_calls: state.awaiting_calls + 1,
						awaiting_ids: addToolUseId(state.awaiting_ids, e.tool_use_id),
						asked_calls: state.asked_calls + 1,
						updated_at: millisOf(envelope),
					}
				: state,
		"agent.custom_tool_use": (state, e, envelope) =>
			state._tag === "Running"
				? {
						...state,
						awaiting_calls: state.awaiting_calls + 1,
						awaiting_ids: addToolUseId(state.awaiting_ids, e.tool_use_id),
						asked_calls: state.asked_calls + 1,
						updated_at: millisOf(envelope),
					}
				: state,
		"agent.mcp_tool_result": (state) => state,
		"agent.thinking": (state) => state,
		"agent.message": (state) => state,
		"span.model_request_end": (state, e, envelope) =>
			state._tag === "Running" && state.open_model_request_id === e.model_request_start_id
				? {
						...state,
						open_model_request_id: null,
						updated_at: millisOf(envelope),
					}
				: state,
		"session.status_idle": (state, e, envelope) =>
			state._tag === "Running" && e.stop_reason.type !== "requires_action"
				? {
						_tag: "Idle" as const,
						workspace_id: state.workspace_id,
						turn: e.turn,
						...runtimeOf(state),
						...sessionModelSpendLimitOf(state),
						...timesOf(state),
						updated_at: millisOf(envelope),
					}
				: state,
		"session.error": (state) => state,
		"turn.abandoned": (state) => state,
		"session.status_terminated": (state, _e, envelope) =>
			state._tag === "Idle" || state._tag === "Running"
				? {
						_tag: "Terminated" as const,
						workspace_id: state.workspace_id,
						archived: false,
						...timesOf(state),
						updated_at: millisOf(envelope),
						archived_at: null,
					}
				: state,
		"session.archived": (state, _e, envelope) =>
			state._tag === "Terminated"
				? {
						_tag: "Terminated" as const,
						workspace_id: state.workspace_id,
						archived: true,
						created_at: state.created_at,
						updated_at: millisOf(envelope),
						archived_at: millisOf(envelope),
					}
				: state,
		"idempotency_key.claimed": (state) => state,
		"session.deleted": () => ({ _tag: "Deleted" as const }),
	},
	reply: {
		SendUserMessage: (state) => ({
			turn:
				state._tag !== "Running"
					? 1
					: state.pending_user_messages > 0
						? state.turn + 1
						: state.turn,
		}),
	},
}) {}
