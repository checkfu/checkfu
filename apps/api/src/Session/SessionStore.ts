import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	ADMISSION_WAIT_MS,
	MAX_SESSION_RUN_PAGE_SIZE,
	MAX_SESSION_RUN_TOOL_CALLS,
} from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { upcomingOccurrences } from "@checkfu/domain/Automation"
import {
	isContextChangeRequest,
	outputGrade,
	RunVerification,
	TurnOutput,
} from "@checkfu/pi/session-protocol"
import type {
	RunVerifyStep,
	TurnOutputContract,
	TurnReplayCall,
} from "@checkfu/pi/session-protocol"
import { decodeSavedOutputs } from "@checkfu/domain/Outputs"
import type { HarnessTurnTiming, SessionRuntime } from "@checkfu/domain/Session"
import { MessageRepeat, TurnContext } from "@checkfu/sdk/Schemas"
import type {
	BudgetStop,
	ModelUsage,
	SessionRemovedResource,
	StopReason,
} from "@checkfu/sdk/Schemas"
import { interruptedByUser, sessionRunStatus } from "./SessionRunStatus.ts"
import {
	sessionEventId,
	sessionRunId,
	submittedSessionEventId,
	addModelUsage,
	HARNESS_UNAVAILABLE,
} from "@checkfu/domain/Session"
import type { RunBudgetReport } from "../Workflow/AutomationStore.ts"
import { applyMigrations } from "../Sqlite/Migrations.ts"
import { drainSqlOutbox, deliveryTiming } from "../Sqlite/Outbox.ts"
import type { DeliverySample, SqlOutboxDrainResult } from "../Sqlite/Outbox.ts"
import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import { MAX_PROCESS_WAKES } from "./ProcessWakeLimit.ts"
import type { ResultTaker } from "./ProcessWakeLimit.ts"
import { sessionDepCacheArchiveKey, sessionDepCachePrefix } from "./SessionDepCache.ts"
import { SESSION_MIGRATIONS } from "./SessionMigrations.ts"
import { historyPassages, clearHistoryIndex, readHistory, searchHistory } from "./SessionHistory.ts"
import {
	MADE_BY_ITS_TURN,
	DEFAULT_SESSION_DETAILS,
	decodeSessionDetails,
	makeSessionRuntimeStore,
} from "./SessionRuntimeStore.ts"
import {
	decodeSessionExtendedContext,
	decodeSessionRuntimeJson,
	importedPublished,
	contextAfterReply,
	EMPTY_MODEL_USAGE,
	EMPTY_PREVIEW_STATE,
	decodeSessionResourcesJson,
} from "./SessionSnapshotCodec.ts"
import type { SessionExtendedContext } from "./SessionSnapshotCodec.ts"
import type { SessionDetailsRecord, SessionModelRequestRecord } from "./SessionRuntimeStore.ts"
import { changeMounts } from "./SessionMountChange.ts"
import type { SessionMountChange } from "./SessionMountChange.ts"
import {
	acceptsModelRequest,
	CURRENT_STEP_SCHEMA_VERSION,
	checkRunSpendAdmission,
	checkSpendAdmission,
	initialSessionCoreState,
	isAutoDrainableStopReason,
	isStoppedBySpend,
	reduceSession,
} from "./SessionState.ts"
import type {
	HoldingStopReason,
	JournalStepSummary,
	ModelAdmission,
	SpendAdmissionDecision,
	SpendStopLimit,
	SessionAction,
	SessionCoreState,
	SessionStopReason,
	SessionTransitionResult,
} from "./SessionState.ts"

import { makeSubagentSpendStore } from "./SubagentSpendStore.ts"
import { runBudgetTurn } from "./SubagentSpend.ts"
import type { SubagentSpendCheck } from "./SubagentSpendStore.ts"

export * from "./SessionRuntimeStore.ts"

/** Current append-only SQLite schema version applied inside each `SessionDO`. */
export const SESSION_SCHEMA_VERSION = SESSION_MIGRATIONS.length
/** Byte threshold above which session event and step payloads spill to R2 storage. */
export const MAX_INLINE_TOOL_RESULT_BYTES = 128 * 1024
/** Maximum number of event rows returned in a single paginated `listEvents` response. */
export const MAX_EVENT_PAGE_LIMIT = 200
/** The step kind that records the commit saving a session's workspace at a turn, for its forks. */
export const WORKSPACE_COMMIT_STEP = "workspace_commit"
/** Maximum serialized byte budget returned in a single paginated `listEvents` response. */
const MAX_EVENT_PAGE_BYTES = 4 * 1024 * 1024
/** Maximum number of pending outbox rows flushed to `TenantDO` in one batch. */
export const MAX_OUTBOX_FLUSH_BATCH = 100
/** Maximum concurrent R2 requests permitted per `SessionDO` invocation (Architecture Invariant #4). */
const MAX_SESSION_R2_CONCURRENCY = 6

/** Canonical R2 prefix for oversized event and step spillover objects belonging to a session. */
export const sessionSpilloverPrefix = (tenantId: string, sessionId: string): string =>
	`session-spillover/${tenantId}/${sessionId}/`

/** The `session.status_terminated` event a terminated session's webhook announces. */
export const SessionTerminatedEvent = Schema.Struct({
	seq: Schema.Int,
	occurred_at: Schema.Int,
	/** The turn that ended the session. An archive belongs to no turn. */
	turn: Schema.optionalKey(Schema.Int),
})

/** Decoded `SessionTerminatedEvent`. */
export type SessionTerminatedEvent = typeof SessionTerminatedEvent.Type

/** Strict zero-default payload schema for durable deletion markers persisted in `SessionDO.session_deletion`. */
export const SessionDeletionMarkerPayload = Schema.Struct({
	progress: Schema.optionalKey(
		Schema.Union([
			Schema.Struct({
				phase: Schema.Literal("automations"),
				after: Schema.optionalKey(Schema.Struct({ id: Schema.String, created_at: Schema.Int })),
			}),
			Schema.Struct({ phase: Schema.Literals(["tenant", "refs", "spillover", "cache", "outbox"]) }),
		]),
	),
	session_id: Schema.String,
	workspace_id: Schema.String,
	created_at: Schema.Int,
	lineage_id: Schema.String,
	ref_name: Schema.String,
	harness_home_ref: Schema.String,
	spillover_prefix: Schema.String,
	dep_cache_key: Schema.String,
	dep_cache_prefix: Schema.String,
	requested_at: Schema.Int,
	runtime_json: Schema.NullOr(Schema.String),
	stop_turn: Schema.NullOr(Schema.Int),
	terminated_webhook: Schema.NullOr(SessionTerminatedEvent),
})

/** Decoded durable deletion marker persisted in `SessionDO.session_deletion`. */
export type SessionDeletionMarker = typeof SessionDeletionMarkerPayload.Type

/** Strict JSON decoder for durable deletion markers stored in `SessionDO.session_deletion`. */
const decodeSessionDeletionMarker = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionDeletionMarkerPayload),
)

/** Strict JSON encoder for durable deletion markers stored in `SessionDO.session_deletion`. */
const encodeSessionDeletionMarker = Schema.encodeSync(
	Schema.fromJsonString(SessionDeletionMarkerPayload),
)

/** Atomic outcome returned by `SessionStore.beginDeletion` and `SessionDO.beginDeletion`. */
export type BeginDeletionResult =
	| { readonly status: "not_found" }
	| { readonly status: "started"; readonly marker: SessionDeletionMarker }
	| { readonly status: "already_deleting"; readonly marker: SessionDeletionMarker }

/** Strict zero-default payload schema for `status_sync` rows in `SessionDO.tenant_outbox`. */
export const SessionStatusSyncOutboxPayload = Schema.Struct({
	idempotencyKey: Schema.String,
	workspaceId: Schema.String,
	sessionId: Schema.String,
	status: Schema.String,
	turn: Schema.Int,
	syncedAt: Schema.Int,
})

/** Decoded `status_sync` outbox payload type. */
export type SessionStatusSyncOutboxPayload = typeof SessionStatusSyncOutboxPayload.Type

/**
 * The model a workspace usage row names: the provider and the model as an agent writes them, such as
 * openrouter/anthropic/claude-sonnet-5.5, so one model reached through two providers stays two rows.
 */
const usageModelId = (provider: string, model: string): string =>
	provider === "" || model.startsWith(`${provider}/`) ? model : `${provider}/${model}`

/** How long a deletion waits for the cost of a model call it cut before it records the call without a price. */
const CUT_CALL_WAIT_MS = 15 * 60_000

/** Strict zero-default payload schema for `usage_settlement` rows in `SessionDO.tenant_outbox`. */
export const SessionUsageSettlementOutboxPayload = Schema.Struct({
	actor: Schema.optionalKey(Schema.NullOr(Schema.String)),
	requestId: Schema.String,
	workspaceId: Schema.String,
	sessionId: Schema.String,
	agentId: Schema.String,
	model: Schema.String,
	inputTokens: Schema.Int,
	outputTokens: Schema.Int,
	totalTokens: Schema.Int,
	costMicroUsd: Schema.NullOr(Schema.Int),
	settledAt: Schema.Int,
	/** The session that started this one as a subagent and counts what it spends. */
	subagentOf: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** What the run whose budget holds the session is told, kept here once the session's own rows are erased. */
	runBudget: Schema.optionalKey(
		Schema.Struct({
			runId: Schema.String,
			report: Schema.Struct({
				payer_id: Schema.String,
				turn: Schema.Int,
				spent_micro_usd: Schema.Int,
				unpriced_requests: Schema.Int,
				unpriced_micro_usd: Schema.optionalKey(Schema.NullOr(Schema.Int)),
			}),
			/** The most the request was expected to cost, when the deletion cut it. Null when that is not known. */
			cut_micro_usd: Schema.optionalKey(Schema.NullOr(Schema.Int)),
		}),
	),
})

/** A model request that this call settled, with the session's state after its cost. */
export interface SettledModelRequest {
	readonly settledAt: number
	readonly transition: SessionTransitionResult
	/** What to report to the Automation run whose budget holds the session, once `run_budget` asked for it. */
	readonly runBudget?: SessionRunBudgetReport | null
	/** The session that counts the request too, because it started this one as a subagent. */
	readonly subagentOf: string | null
}

/** A session's spend so far, for the Automation run whose budget holds it. */
export interface SessionRunBudgetReport {
	readonly runId: string
	readonly report: RunBudgetReport
}

/** The report kept for a session whose rows are erased, with the request the deletion cut when its cost never came. */
export const keptRunBudgetReport = ({
	runBudget,
	costMicroUsd,
}: SessionUsageSettlementOutboxPayload): SessionRunBudgetReport | undefined => {
	if (runBudget?.cut_micro_usd === undefined || costMicroUsd !== null) {
		return runBudget
	}
	const { runId, report, cut_micro_usd } = runBudget
	const unpriced = report.unpriced_micro_usd ?? null
	return {
		runId,
		report: {
			...report,
			unpriced_requests: report.unpriced_requests + 1,
			unpriced_micro_usd:
				cut_micro_usd === null || unpriced === null ? null : unpriced + cut_micro_usd,
		},
	}
}

/** Decoded `usage_settlement` outbox payload type. */
export type SessionUsageSettlementOutboxPayload = typeof SessionUsageSettlementOutboxPayload.Type

/**
 * Payload of a `time_usage` row, keyed by the event that ended the time: a tool result's machine
 * time, or a turn's running stretch that a status_idle or status_terminated event closed.
 */
const SessionTimeUsageOutboxPayload = Schema.Struct({
	eventId: Schema.String,
	workspaceId: Schema.String,
	sessionId: Schema.String,
	agentId: Schema.String,
	automationId: Schema.optionalKey(Schema.String),
	meter: Schema.Literals(["machine", "agent"]).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("machine" as const)),
	),
	durationMs: Schema.Int,
	occurredAt: Schema.Int,
})
/** Decoded outbox payload of a tool call's machine time or a turn's running time. */
type SessionTimeUsageOutboxPayload = typeof SessionTimeUsageOutboxPayload.Type

/** Decodes a stored time usage outbox payload. */
export const decodeSessionTimeUsageOutboxPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionTimeUsageOutboxPayload),
)

/** Outbox payload of a settled run: one row of the workspace's run index. */
export const SessionRunSummaryOutboxPayload = Schema.Struct({
	runId: Schema.String,
	evalRunId: Schema.optionalKey(Schema.String),
	/** The session whose turn started this one as its subagent. */
	parentSessionId: Schema.optionalKey(Schema.String),
	/** The Automation run that ends as this turn does. */
	endsRunId: Schema.optionalKey(Schema.String),
	workspaceId: Schema.String,
	sessionId: Schema.String,
	agentId: Schema.String,
	agentVersion: Schema.Int,
	turn: Schema.Int,
	status: Schema.String,
	stopReason: Schema.NullOr(Schema.String),
	errorType: Schema.NullOr(Schema.String),
	costMicroUsd: Schema.Int,
	/** Model requests with no known price; left out by an older build. */
	unpricedRequests: Schema.optionalKey(Schema.Int),
	inputTokens: Schema.Int,
	outputTokens: Schema.Int,
	toolCalls: Schema.Int,
	startedAt: Schema.NullOr(Schema.Int),
	finishedAt: Schema.Int,
	firstTokenMs: Schema.NullOr(Schema.Int),
	firstToolMs: Schema.NullOr(Schema.Int),
	/** The tool whose successful call ended a completed turn, which hands the work off when the agent lists it. */
	handoffCandidate: Schema.optionalKey(Schema.String),
	/** The person the run is for; left out by an older build. */
	actor: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** A model request settled after the run was sent: only the run index takes the new cost. */
	corrected: Schema.optionalKey(Schema.Literal(true)),
})
/** Decoded outbox payload of a settled run. */
export type SessionRunSummaryOutboxPayload = typeof SessionRunSummaryOutboxPayload.Type

/** Decodes a stored settled-run outbox payload. */
export const decodeSessionRunSummaryOutboxPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionRunSummaryOutboxPayload),
)

const EvalSettlementOutboxPayload = Schema.Struct({
	workspaceId: Schema.String,
	sessionId: Schema.String,
	evalRunId: Schema.String,
	/** The messages that waited their hour for a running slot and were dropped, so no run settled. */
	dropped: Schema.optionalKey(Schema.Array(Schema.String)),
})
/** Decodes a stored settlement of an eval run's case. */
export const decodeEvalSettlementOutboxPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(EvalSettlementOutboxPayload),
)

const ErrorTypeOf = Schema.fromJsonString(
	Schema.Struct({ error: Schema.Struct({ type: Schema.String }) }),
)
const decodeErrorType = Schema.decodeUnknownOption(ErrorTypeOf)

const EventMachineTime = Schema.Struct({
	reason: Schema.optionalKey(Schema.String),
	machine: Schema.Struct({
		duration_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		setup_ms: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	}),
})
const decodeEventMachineTime = Schema.decodeUnknownOption(EventMachineTime)

/** Coordinates of a committed idle event awaiting workspace webhook delivery. */
export const decodeIdleWebhook = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			workspaceId: Schema.String,
			sessionId: Schema.String,
			seq: Schema.Int,
			occurred_at: Schema.Int,
			turn: Schema.optionalKey(Schema.Int),
		}),
	),
)

/** A stored idle webhook, which the object sends as soon as the ending is committed. */
type StoredIdleWebhook = ReturnType<typeof decodeIdleWebhook> & {
	readonly outboxSeq: number
}

/** Coordinates of a stored outputs record awaiting workspace webhook delivery. */
export const decodeOutputsWebhook = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			workspaceId: Schema.String,
			sessionId: Schema.String,
			turn: Schema.Int,
			occurred_at: Schema.Int,
			saved_files: Schema.optionalKey(Schema.Boolean),
		}),
	),
)

/** A delayed failure may only close the segment and request it observed. */
export interface TurnFailureFence {
	readonly turn: number
	readonly segment: number
	readonly openRequestId: string | null
}

/** How a segment of the running turn is over. */
type SegmentEnding =
	| {
			readonly type: "replied"
			readonly stopReason: "end_turn" | "refusal" | "tool_limit"
			readonly input: ReadonlyArray<string>
			readonly text: string
			readonly lateInputs?: ReadonlyArray<string>
			readonly output?: TurnOutput
			readonly verification?: RunVerification
			readonly timing?: HarnessTurnTiming
	  }
	/** The harness waits for answers to tool calls. */
	| { readonly type: "parked" }
	| { readonly type: "aborted" }
	| {
			readonly type: "failed"
			readonly error: { readonly type: string; readonly message: string }
			readonly terminal: boolean
	  }
	/** The spend limit refused the segment before it started. */
	| { readonly type: "refused" }
	/** A person interrupted the turn while it was paused. */
	| { readonly type: "dismissed" }

/** One ending of an open segment, as the harness or a person caused it. */
export interface EndTurnSegmentInput extends TurnFailureFence {
	readonly usage: ModelUsage
	readonly ending: SegmentEnding
	/** The budget that stopped the turn, once `needs_budget_stop` asked for it. */
	readonly budgetStop?: BudgetStop | null
}

/** What an ending became once the stored spend stop, interrupt and queued input were applied. */
export type EndTurnSegmentResult =
	| {
			readonly type: "ended"
			readonly stopReason: StopReason
			readonly state: SessionCoreState
			readonly events: ReadonlyArray<SessionEventRow>
			readonly webhook: StoredIdleWebhook | null
	  }
	| {
			readonly type: "paused" | "continues"
			readonly state: SessionCoreState
			readonly events: ReadonlyArray<SessionEventRow>
			readonly webhook: StoredIdleWebhook | null
	  }
	/** Nothing is written: the workspace has to name the budget that stopped the turn. */
	| {
			readonly type: "needs_budget_stop"
			readonly agentId: string
			readonly reason: "budget_reached" | "budget_unavailable"
			/** Left out for a turn that the previous release stopped. */
			readonly limit?: "workspace"
	  }

const TRACE_EXPORT_ATTEMPTS_BEFORE_ERASURE = 12
const OUTBOX_KINDS = [
	"idle_webhook",
	"outputs_webhook",
	"status_sync",
	"usage_settlement",
	"time_usage",
	"run_summary",
	"eval_settlement",
	"trace_export",
] as const
// machine_usage rows were written before time_usage carried a meter; their payload decodes as machine time.
const outboxKindOf = (raw: string): SessionOutboxItem["kind"] =>
	raw === "machine_usage"
		? "time_usage"
		: (OUTBOX_KINDS.find((kind) => kind === raw) ?? "newer_release")

/** Strict JSON decoder for `status_sync` rows drained from `tenant_outbox`. */
export const decodeSessionStatusSyncOutboxPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionStatusSyncOutboxPayload),
)

/** Strict JSON decoder for `usage_settlement` rows drained from `tenant_outbox`. */
export const decodeSessionUsageSettlementOutboxPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionUsageSettlementOutboxPayload),
)

/** Strict zero-default schema for an image attachment inside a queued `pending_inputs` payload. */
const SessionPendingInputImageSchema = Schema.Struct({
	file_id: Schema.String,
	media_type: Schema.Literals(["image/gif", "image/jpeg", "image/png", "image/webp"]),
})

/** Strict zero-default payload schema for rows persisted in `SessionDO.pending_inputs`. */
export const SessionPendingInputPayload = Schema.Struct({
	event_id: Schema.String,
	text: Schema.String,
	images: Schema.Array(SessionPendingInputImageSchema),
	turn: Schema.Int,
})

/** Decoded payload for a queued user input stored in `SessionDO.pending_inputs`. */
export type SessionPendingInputPayload = typeof SessionPendingInputPayload.Type

/** Strict JSON decoder for queued user input rows stored in `SessionDO.pending_inputs`. */
const decodeSessionPendingInputPayload = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionPendingInputPayload),
)

/** Strict JSON encoder for queued user input rows stored in `SessionDO.pending_inputs`. */
const encodeSessionPendingInputPayload = Schema.encodeSync(
	Schema.fromJsonString(SessionPendingInputPayload),
)

/** The ID of the event that records that a message waits for a running slot. */
export const queuedInputEventId = (sessionId: string, inputId: string): string =>
	submittedSessionEventId(sessionId, `status-queued:${inputId}`)

/** Persisted row returned when listing queued user inputs from `SessionDO.pending_inputs`. */
export interface PendingInputRow {
	readonly canSteer?: boolean
	readonly seq: number
	readonly inputId: string
	readonly payload: SessionPendingInputPayload
	readonly createdAt: number
}

/** A turn must be active and able to accept more work. */
export const acceptsSteering = ({ state, details }: Pick<SessionSnapshot, "state" | "details">) =>
	state.status === "running" &&
	!isStoppedBySpend(state) &&
	state.turn > 0 &&
	!details.archived &&
	!details.interrupted

const turnHasSettings = (turn: number, context: SessionExtendedContext) =>
	[
		context.output_contracts,
		context.verify_steps,
		context.run_spend_limits,
		context.replay_calls,
	].some((byTurn) => byTurn?.[String(turn)] !== undefined)

/** A message with its own run settings must keep its turn. */
export const needsOwnTurn = (
	{ images, turn }: SessionPendingInputPayload,
	context: SessionExtendedContext,
) => images.length > 0 || turnHasSettings(turn, context)

/** One call of a history import, as the session object took it. */
export type ImportHistoryResult =
	| { readonly status: "imported"; readonly imported: number }
	| { readonly status: "repeated"; readonly imported: number }
	| { readonly status: "not_found" }
	| { readonly status: "archived" }
	| { readonly status: "has_turns" }
	| { readonly status: "contradicts" }
	| { readonly status: "out_of_order"; readonly imported: number }
	| { readonly status: "before_previous" }

/**
 * What cancelling a waiting message did: a queued one is taken back with a mark to publish, a scheduled
 * one is dropped before it was ever an event, and one that already joined a turn is gone.
 */
export type PendingInputCancellation =
	| { readonly type: "taken_back"; readonly mark: SessionEventRow }
	| { readonly type: "unscheduled" }
	| { readonly type: "gone" }

/**
 * The settings of the extended context that a request changes; null takes one away. The object writes the rest of
 * the context as its turns run, so a request never sends the context back whole.
 */
export interface SessionContextChange {
	readonly mcp_server_credentials?: SessionExtendedContext["mcp_server_credentials"]
	readonly model_spend_limit_micro_usd?: number | null
	readonly workspace_model?: NonNullable<SessionExtendedContext["workspace_model"]> | null
	readonly refused_agent_update?: NonNullable<SessionExtendedContext["refused_agent_update"]>
}

/** The stored details a request changes beside the extended context. */
export type SessionSettingsPatch = Omit<Partial<SessionDetailsRecord>, "system_context_json">

/** A change of a Session to another version of its Agent, worked out from the resources it had. */
export interface AgentVersionMove {
	readonly from: number
	readonly to: number
	readonly harness: string
	readonly model: string
	/** The JSON of the resources the move was worked out from. */
	readonly from_resources: string
	readonly removed_resources: ReadonlyArray<SessionRemovedResource>
	readonly patch: SessionSettingsPatch
	readonly context: SessionContextChange
}

/** `busy` while a turn runs or waits for an answer, `superseded` when another move or a change of the resources came first. */
export type AgentVersionMoveResult =
	| { readonly type: "moved"; readonly event: SessionEventRow }
	| { readonly type: "busy" }
	| { readonly type: "ended" }
	| { readonly type: "superseded" }

/** What a Session did with a request for another model: took it, or why it did not. */
export type RuntimeSelection = "selected" | "terminated" | "running" | "requires_action"

/** A model spend limit of a session or of its running run that lets no further request go. */
export interface SpentLimit {
	readonly limit: "session" | "run"
	readonly reason: "budget_reached" | "budget_unavailable"
}

/** A session a subagent tool started from this session, with the turn that started it. */
export interface SubagentSessionRow {
	readonly sessionId: string
	readonly turn: number
}

const MessageRepeatJson = Schema.fromJsonString(MessageRepeat)
const encodeMessageRepeat = Schema.encodeSync(MessageRepeatJson)
const decodeMessageRepeat = Schema.decodeSync(MessageRepeatJson)

const repeatOf = (row: SqlRow): MessageRepeat | null => {
	const json = rowNullableString(row, "repeat_json")
	return json === null ? null : decodeMessageRepeat(json)
}

/** A message held in `SessionDO.scheduled_inputs` until its time comes, or until its next time when it repeats. */
export interface ScheduledInputRow {
	readonly inputId: string
	readonly scheduledFor: number
	readonly repeat: MessageRepeat | null
	readonly payload: SessionPendingInputPayload
	readonly createdAt: number
}

/** What scheduling a message did. */
export type ScheduleUserMessageResult =
	| { readonly status: "scheduled"; readonly turn: number }
	| { readonly status: "duplicate"; readonly turn: number }
	/** An event of another type has the ID. */
	| { readonly status: "conflict" }
	/** The message with the ID waited too long for a running slot. */
	| { readonly status: "dropped" }
	| { readonly status: "full"; readonly count: number }
	| { readonly status: "not_found" }
	| { readonly status: "archived" }

/** Heartbeat metadata recorded for the currently active run in `SessionDO.runs`. */
export interface ActiveRunHeartbeat {
	readonly runId: string
	readonly turn: number
	readonly startedAt: number
	readonly lastHeartbeatAt: number
}

/** What a message asks of the turn that reads it, stored with the message. */
interface RunSettings {
	readonly output?: TurnOutputContract
	readonly verify?: RunVerifyStep
	readonly replay?: ReadonlyArray<TurnReplayCall>
	readonly run_spend_limit_micro_usd?: number
}

const hasRunSettings = ({ output, verify, replay, run_spend_limit_micro_usd }: RunSettings) =>
	(output ?? verify ?? replay ?? run_spend_limit_micro_usd) !== undefined

/** The archive of a session, as its one write stored it. */
export interface SessionArchiving {
	readonly turn: number
	readonly terminated: SessionEventRow
	readonly events: ReadonlyArray<SessionEventRow>
}

/** Input parameters for atomically starting a turn or queuing a user message in `SessionDO`. */
export interface SubmitUserInputRequest extends RunSettings {
	readonly runId: string
	readonly inputId: string
	readonly automationId?: string
	readonly text: string
	readonly images: ReadonlyArray<typeof SessionPendingInputImageSchema.Type>
	readonly maxPending: number
	readonly expectedTenantId?: string
	readonly eventPayload?: unknown
	/** Messages the same new turn reads before this one, stored with it. They can only start a turn, never wait. */
	readonly earlier?: ReadonlyArray<{ readonly inputId: string; readonly eventPayload: unknown }>
	/** The running turn the harness already admitted this input into; recorded in that turn when it still runs. */
	readonly steeredTurn?: number
	/** An idle session waits for a running slot, so the input queues instead of starting a turn. */
	readonly awaitingAdmission?: boolean
}

/** Atomic outcome returned by `SessionStore.submitUserInput` and `SessionDO.submitUserInput`. */
export type SubmitUserInputResult =
	| { readonly status: "not_found" }
	| { readonly status: "archived" }
	| { readonly status: "paused" }
	| { readonly status: "queue_full"; readonly queue_length: number }
	| {
			readonly status: "duplicate"
			readonly turn: number
			readonly started: boolean
			readonly state: SessionCoreState
			readonly event: SessionEventRow
	  }
	| {
			readonly status: "started"
			readonly turn: number
			readonly runId: string
			readonly state: SessionCoreState
			readonly details: SessionDetailsRecord
			readonly priorInputs: ReadonlyArray<SessionPendingInputPayload>
			readonly earlierEvents: ReadonlyArray<SessionEventRow>
			readonly event: SessionEventRow | null
	  }
	| {
			readonly status: "queued"
			readonly turn: number
			readonly queueDepth: number
			/** The session is idle and the messages waiting ahead of this one should start their turn now. */
			readonly startsWaiting?: true
			readonly state: SessionCoreState
			readonly event: SessionEventRow | null
	  }
	| {
			readonly status: "steered"
			readonly turn: number
			readonly state: SessionCoreState
			readonly event: SessionEventRow | null
	  }

/** A message in the session's log. A dropped one still waited when the session ended, so it never runs. */
export interface TakenInput {
	readonly event: SessionEventRow
	readonly status: "waiting" | "taken" | "dropped"
}

/** Atomic outcome returned by `SessionStore.drainPendingInputs` and `SessionDO.drainPendingInputs`. */
export type DrainPendingInputsResult =
	| { readonly claimed: false; readonly inputs: ReadonlyArray<SessionPendingInputPayload> }
	| {
			readonly claimed: true
			readonly turn: number
			readonly runId: string
			readonly inputs: ReadonlyArray<SessionPendingInputPayload>
			readonly state: SessionCoreState
			readonly details: SessionDetailsRecord
	  }

const SpilloverMetaFieldsSchema = Schema.Struct({
	tool_use_id: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
	is_error: Schema.optionalKey(Schema.UndefinedOr(Schema.Boolean)),
	truncated: Schema.optionalKey(Schema.UndefinedOr(Schema.Boolean)),
	subagent_id: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
	mcp_server_name: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
	name: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
	rejected: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
	unconfirmed: Schema.optionalKey(Schema.UndefinedOr(Schema.Boolean)),
	machine: Schema.optionalKey(Schema.Unknown),
	actor: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
	traceparent: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
})
const decodeSpilloverMetaFields = Schema.decodeUnknownOption(SpilloverMetaFieldsSchema)

const actorOf = (payload: unknown): string | null =>
	Option.getOrUndefined(decodeSpilloverMetaFields(payload))?.actor ?? null

/** Minimal R2 byte storage port used by `SessionStore` for spillover and durable deletion cleanup. */
export interface SessionSpilloverR2Port {
	readonly put: (key: string, bytes: Uint8Array) => Promise<void>
	readonly get: (key: string) => Promise<Uint8Array | null>
	readonly delete?: (key: string) => Promise<void>
	readonly list?: (options: {
		readonly prefix: string
		readonly cursor?: string
		readonly limit?: number
	}) => Promise<{
		readonly keys: ReadonlyArray<string>
		readonly truncated: boolean
		readonly cursor?: string
	}>
	readonly deleteMany?: (keys: ReadonlyArray<string>) => Promise<void>
}

/** Immutable and timestamp metadata persisted for a session in `session_meta`. */
export interface SessionMeta {
	readonly sessionId: string
	readonly tenantId: string
	readonly agentId: string
	readonly agentVersion: number
	readonly environmentId: string
	readonly harness: string
	readonly model: string
	readonly lineageId: string
	readonly refName: string
	readonly harnessHomeRef: string
	readonly parentSessionId: string | null
	readonly createdAt: number
	readonly updatedAt: number
}

/** Persisted row in the per-session append-only `events` log. */
export interface SessionEventRow {
	readonly seq: number
	readonly eventId: string
	readonly turn: number
	readonly type: string
	readonly payloadJson: string
	readonly spilloverR2Key: string | null
	readonly bytes: number
	readonly commitId: string | null
	readonly createdAt: number
}

const SessionEventRowSchema = Schema.Struct({
	seq: Schema.Int,
	eventId: Schema.String,
	turn: Schema.Int,
	type: Schema.String,
	payloadJson: Schema.String,
	spilloverR2Key: Schema.NullOr(Schema.String),
	bytes: Schema.Int,
	commitId: Schema.NullOr(Schema.String),
	createdAt: Schema.Finite,
})

const SessionRunToolCallSchema = Schema.Struct({
	type: Schema.String,
	toolUseId: Schema.String,
	name: Schema.String,
	serverName: Schema.NullOr(Schema.String),
	/** Null until the call has a result. */
	isError: Schema.NullOr(Schema.Boolean),
})

/** One tool call a turn made, read from its tool events. */
export type SessionRunToolCall = typeof SessionRunToolCallSchema.Type

const SessionRunRecordSchema = Schema.Struct({
	turn: Schema.Int,
	/** stopped: the run ended without running to a settle event of its own. */
	status: Schema.Literals(["queued", "running", "paused", "settled", "stopped"]),
	firstSeq: Schema.NullOr(Schema.Int),
	lastSeq: Schema.NullOr(Schema.Int),
	startedAt: Schema.NullOr(Schema.Finite),
	/** The idle or terminated event that ended or paused the turn. */
	settledBy: Schema.NullOr(SessionEventRowSchema),
	message: Schema.NullOr(SessionEventRowSchema),
	error: Schema.NullOr(SessionEventRowSchema),
	toolCalls: Schema.Array(SessionRunToolCallSchema),
	toolCallCount: Schema.Int,
	/** The actor of the message that started the turn; absent on runs stored before it was kept. */
	actor: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** The call whose successful result came last; absent on runs stored before it was kept. */
	lastSucceeded: Schema.optionalKey(Schema.NullOr(SessionRunToolCallSchema)),
	output: Schema.optionalKey(TurnOutput),
	verification: Schema.optionalKey(RunVerification),
})

/** One turn of a session read as a run: where it stands and the events that describe its outcome. */
export type SessionRunRecord = typeof SessionRunRecordSchema.Type & {
	/** On a queued run that waits for another message: why the turn before it stopped. */
	readonly heldBy?: HoldingStopReason
}

// A filtered page reads at most this many turns, then answers what it found with a cursor.
const MAX_SESSION_RUN_FILTER_SCAN = 1000

/** The tool whose successful call was the last of a turn that ended idle: a handoff when the agent lists it. */
const runHandoffCandidate = (run: SessionRunRecord): string | undefined =>
	run.status === "settled" && run.settledBy?.type === "session.status_idle"
		? (run.lastSucceeded?.name ?? undefined)
		: undefined

/** Whether a run ended its turn with its last successful call to one of the agent's handoff tools. */
export const runHandedOff = (
	run: SessionRunRecord,
	handoffTools: ReadonlyArray<string>,
): boolean => {
	const candidate = runHandoffCandidate(run)
	return candidate !== undefined && handoffTools.includes(candidate)
}

const decodeStoredRun = Schema.decodeUnknownSync(Schema.fromJsonString(SessionRunRecordSchema))

const decodeIdleContext = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ context: Schema.optionalKey(TurnContext) })),
)

const decodeStopReason = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ stop_reason: Schema.Struct({ type: Schema.String }) })),
)

const decodeStopReasonType = (payloadJson: string): string | null => {
	const decoded = decodeStopReason(payloadJson)
	return decoded._tag === "Some" ? decoded.value.stop_reason.type : null
}

const TURN_EVENTS_SQL = (() => {
	const uses = "'agent.tool_use', 'agent.mcp_tool_use', 'agent.custom_tool_use'"
	const results = "'agent.tool_result', 'agent.mcp_tool_result', 'user.custom_tool_result'"
	const kept =
		"'agent.message', 'session.error', 'session.status_idle', 'session.status_terminated'"
	return [
		"SELECT seq, event_id, turn, type, spillover_r2_key, bytes, commit_id, created_at,",
		`CASE WHEN type IN (${kept}) THEN payload_json END AS payload_json,`,
		`CASE WHEN type IN (${uses}, ${results}) THEN COALESCE(json_extract(payload_json, '$.tool_use_id'), json_extract(payload_json, '$.custom_tool_use_id')) END AS tool_use_id,`,
		`CASE WHEN type IN (${uses}) THEN json_extract(payload_json, '$.name') END AS name,`,
		`CASE WHEN type IN (${uses}) THEN json_extract(payload_json, '$.mcp_server_name') END AS server_name,`,
		`CASE WHEN type IN (${results}) THEN json_extract(payload_json, '$.is_error') END AS is_error,`,
		"CASE WHEN type = 'user.message' THEN json_extract(payload_json, '$.actor') END AS actor",
		"FROM events WHERE turn = ? ORDER BY seq ASC",
	].join(" ")
})()

const pausedBy = (event: SessionEventRow): boolean =>
	event.type === "session.status_idle" &&
	decodeStopReasonType(event.payloadJson) === "requires_action"

const running = (run: SessionRunRecord): SessionRunRecord => ({
	...run,
	status: "running",
	settledBy: null,
	message: null,
	error: null,
})

/** The lineage a session saves its workspace in, and the commits one of its turns ran between. */
export interface SessionRunCommits {
	readonly lineageId: string
	readonly cloneCommitId: string | null
	readonly fromCommitId: string | null
	readonly toCommitId: string | null
}

/** Paginated slice of a session's runs with its continuation turn cursor. */
export interface SessionRunPage {
	readonly data: ReadonlyArray<SessionRunRecord>
	readonly nextAfterTurn: number | null
}

/** Paginated slice of session events with its continuation sequence cursor. */
export interface SessionEventPage {
	readonly data: ReadonlyArray<SessionEventRow>
	readonly nextAfterSeq: number | null
	readonly hasMore: boolean
}

/** Queued asynchronous outbox record awaiting delivery from `SessionDO` to `TenantDO`. */
export interface SessionOutboxItem {
	readonly seq: number
	/** newer_release: a kind this release does not know, written by a newer one; it is kept for that release. */
	readonly kind:
		| "idle_webhook"
		| "outputs_webhook"
		| "status_sync"
		| "usage_settlement"
		| "time_usage"
		| "run_summary"
		| "eval_settlement"
		| "trace_export"
		| "newer_release"
	readonly payloadJson: string
	readonly queuedAt: number
	readonly dueAt: number
	readonly attempts: number
	/** What a summary's goals are measured on, read as the row is claimed. Missing once the run is erased. */
	readonly run?: { readonly events: ReadonlySet<string>; readonly output: TurnOutput | undefined }
}

/** Pagination options for exporting a bounded page of events when forking a session. */
export interface SessionForkExportOptions {
	readonly afterSeq?: number
	readonly limit?: number
	readonly maxBytes?: number
}

/** Options controlling multi-page fork event imports into a newly created fork `SessionDO`. */
export interface ImportForkEventsOptions {
	readonly appendChunk?: boolean
	readonly finalize?: boolean
	readonly turnAtSeq?: number
}

/** Paginated point-in-time event log and repo commit snapshot exported when forking a session. */
export interface SessionForkSnapshot {
	readonly importSummary?: string
	readonly events: ReadonlyArray<SessionEventRow>
	readonly commitIdAtSeq: string | null
	readonly turnAtSeq: number
	/** The newest turn that had ended at the cutoff: later events of an unfinished turn do not count. */
	readonly endedTurnAtSeq: number
	readonly lineageId: string
	readonly cutoffSeq: number
	/** The source's newest event; a cutoff past it names no event. Missing from older objects. */
	readonly latestSeq?: number
	readonly nextAfterSeq: number | null
	readonly hasMore: boolean
}

/** Summary report produced when flushing `SessionDO.tenant_outbox` rows. */
export type OutboxFlushResult = SqlOutboxDrainResult

/**
 * What a session's object holds: no session, a session, an archived one, or one deleted (its ID is
 * never used again).
 */
export type SessionSlot = "free" | "live" | "archived" | "deleted"

/** Identity supplied by the caller that created a fork. */
export interface ForkIdentity {
	readonly key_hash: string
	readonly fingerprint: string
}

/** Initial metadata and core state returned by `initSession`. */
export interface InitSessionResult {
	readonly meta: SessionMeta
	readonly state: SessionCoreState
}

/** Combined meta, reducer state, and runtime details read in a single SessionDO RPC. */
export interface SessionSnapshot {
	readonly unpricedAcks?: number
	readonly meta: SessionMeta
	readonly state: SessionCoreState
	readonly details: SessionDetailsRecord & {
		/** The turn and workspace of the archived session are still being stopped. */
		readonly stopping?: true
	}
}

const SessionCoreStateSchema = Schema.Struct({
	status: Schema.Literals(["idle", "running", "paused", "terminated"]),
	turn: Schema.Finite,
	activeRunId: Schema.NullOr(Schema.String),
	stepsInTurn: Schema.Finite,
	openToolCalls: Schema.Array(
		Schema.Struct({
			callId: Schema.String,
			toolName: Schema.String,
			startedAt: Schema.Finite,
		}),
	),
	pendingInputs: Schema.Array(Schema.String),
	steered: Schema.Finite,
	pendingActionCallIds: Schema.Array(Schema.String),
	recoveryStrikes: Schema.Array(Schema.Finite),
	spend: Schema.Struct({
		limitMicroUsd: Schema.optional(Schema.Finite),
		settledMicroUsd: Schema.Finite,
		requestsStarted: Schema.Finite,
		requestsSettled: Schema.Finite,
		unpricedRequests: Schema.Finite,
		tenantBudgetBlocked: Schema.Boolean,
		turnSpendStop: Schema.optionalKey(Schema.Literals(["budget_reached", "budget_unavailable"])),
		turnSpendLimit: Schema.optionalKey(
			Schema.Literals([
				"workspace",
				"automation_run",
				"run",
				"session",
				"parent_session",
				"unread",
			]),
		),
	}),
	lastStopReason: Schema.NullOr(
		Schema.Literals([
			"end_turn",
			"refusal",
			"budget_reached",
			"budget_unavailable",
			"interrupted",
			"recovery_exhausted",
			"error",
		]),
	),
	headCommitId: Schema.NullOr(Schema.String),
})

const decodeRawSessionCoreState = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionCoreStateSchema),
)

const decodeSessionCoreState = (raw: string): SessionCoreState => {
	const decoded = decodeRawSessionCoreState(raw)
	return {
		...decoded,
		spend: {
			...decoded.spend,
			limitMicroUsd: decoded.spend.limitMicroUsd,
		},
	}
}

const textEncoder = new TextEncoder()

const runBoundedR2 = async <T>(
	items: ReadonlyArray<T>,
	worker: (item: T) => Promise<void>,
): Promise<void> => {
	if (items.length === 0) {
		return
	}
	const concurrency = Math.min(MAX_SESSION_R2_CONCURRENCY, items.length)
	let cursor = 0
	const runWorker = async (): Promise<void> => {
		while (cursor < items.length) {
			const index = cursor
			cursor += 1
			const item = items[index]
			if (item !== undefined) {
				await worker(item)
			}
		}
	}
	await Promise.all(Array.from({ length: concurrency }, () => runWorker()))
}

const bestEffortDeleteSpillover = async (
	spillover: SessionSpilloverR2Port | undefined,
	keys: ReadonlyArray<string>,
): Promise<void> => {
	if (spillover === undefined || keys.length === 0) {
		return
	}
	try {
		if (spillover.deleteMany !== undefined) {
			await spillover.deleteMany(keys)
			return
		}
		if (spillover.delete !== undefined) {
			const del = spillover.delete
			await runBoundedR2(keys, (key) => del(key))
		}
	} catch {
		// Best-effort cleanup of staged spillover objects must not mask the primary outcome.
	}
}

const rewriteSpilloverPayloadJson = (payloadJson: string, newSpilloverKey: string): string => {
	try {
		const parsed: unknown = JSON.parse(payloadJson)
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return JSON.stringify({
				...parsed,
				spillover_r2_key: newSpilloverKey,
			})
		}
	} catch {
		// Leave non-JSON or non-object payloads untouched.
	}
	return payloadJson
}

/**
 * The events a settled turn moves to R2 when the session archives old turns: the heavy ones no
 * stored record reads again. Messages stay inline for history search, session events for how turns
 * ended, and user events for retried inputs.
 */
const ARCHIVED_EVENT_TYPES = [
	"agent.thinking",
	"agent.tool_use",
	"agent.tool_result",
	"agent.mcp_tool_use",
	"agent.mcp_tool_result",
	"agent.custom_tool_use",
] as const

/** What an archived event's row holds in place of its payload. */
export const ARCHIVED_PAYLOAD_JSON = '{"archived":true}'

const ARCHIVED_TYPES_SQL = ARCHIVED_EVENT_TYPES.map((type) => `'${type}'`).join(", ")

/** The most turns one call to `archiveTurns` moves, so a long backlog is worked off in steps. */
const MAX_ARCHIVED_TURNS_PER_CALL = 8

const ArchivedTurn = Schema.fromJsonString(
	Schema.Struct({
		events: Schema.Array(Schema.Struct({ seq: Schema.Int, payload_json: Schema.String })),
	}),
)
const decodeArchivedTurn = Schema.decodeUnknownSync(ArchivedTurn)

/** The bytes a row counts for in a page: its payload as it was appended, stored apart or not. */
const pageBytesOf = (row: SessionEventRow): number =>
	row.payloadJson === ARCHIVED_PAYLOAD_JSON || row.spilloverR2Key !== null
		? row.bytes
		: row.payloadJson.length

const decodeEventRow = (row: SqlRow): SessionEventRow => ({
	seq: rowNumber(row, "seq"),
	eventId: rowString(row, "event_id"),
	turn: rowNumber(row, "turn"),
	type: rowString(row, "type"),
	payloadJson: rowString(row, "payload_json"),
	spilloverR2Key: rowNullableString(row, "spillover_r2_key"),
	bytes: rowNumber(row, "bytes"),
	commitId: rowNullableString(row, "commit_id"),
	createdAt: rowNumber(row, "created_at"),
})

// Stops reading at the byte budget, so a page of large events is never held whole.
const takeEventPage = (
	rows: Iterable<SqlRow>,
	limit: number,
	maxBytes: number,
): Pick<SessionEventPage, "data" | "hasMore"> => {
	const data: Array<SessionEventRow> = []
	let totalBytes = 0
	for (const raw of rows) {
		const row = decodeEventRow(raw)
		totalBytes += pageBytesOf(row)
		if (data.length === limit || (data.length > 0 && totalBytes > maxBytes)) {
			return { data, hasMore: true }
		}
		data.push(row)
	}
	return { data, hasMore: false }
}

const decodeMeta = (row: SqlRow): SessionMeta => ({
	sessionId: rowString(row, "session_id"),
	tenantId: rowString(row, "tenant_id"),
	agentId: rowString(row, "agent_id"),
	agentVersion: rowNumber(row, "agent_version"),
	environmentId: rowString(row, "environment_id"),
	harness: rowString(row, "harness"),
	model: rowString(row, "model"),
	lineageId: rowString(row, "lineage_id"),
	refName: rowString(row, "ref_name"),
	harnessHomeRef: rowString(row, "harness_home_ref"),
	parentSessionId: rowNullableString(row, "parent_session_id"),
	createdAt: rowNumber(row, "created_at"),
	updatedAt: rowNumber(row, "updated_at"),
})

const SNAPSHOT_SELECT_SQL =
	"SELECT m.unpriced_acks, m.session_id, m.tenant_id, m.agent_id, m.agent_version, m.environment_id, m.harness, m.model, m.lineage_id, m.ref_name, m.harness_home_ref, m.parent_session_id, m.state_json, m.created_at, m.updated_at, d.id AS details_present, d.title, d.metadata_json, d.overrides_json, d.resources_json, d.system_context_json, d.runtime_json, d.archived, d.archived_at, d.deleted, d.initial_messages_remaining, d.model_spend_limit_json, d.open_model_request_id, d.model_requests_started, d.awaiting_ids_json, d.asked_calls, d.interrupted FROM session_meta m LEFT JOIN session_details d ON d.id = m.id WHERE m.id = 1"

/** The highest turn number after a turn that a message left: handed to that turn, taken back, or dropped from the queue. One row, null when none did. */
const LEFT_TURN_COLUMN =
	"MAX(turn) AS left_turn FROM events WHERE turn > ? AND type IN ('user.message_steered', 'user.message_cancelled', 'session.status_queued')"

/**
 * The turn number after the last one. One that a message left is not given again: its caller holds it as a run id.
 * Turn 1 is the exception while no turn has it, because a session's setup belongs to it.
 */
const nextTurn = (lastTurn: number, left: SqlRow | undefined): number =>
	lastTurn === 0 || left === undefined
		? lastTurn + 1
		: Math.max(lastTurn, rowNullableNumber(left, "left_turn") ?? 0) + 1

/** Creates the authoritative SQLite store for a single `SessionDO` instance. */
export const makeSessionStore = (
	sql: DoSql,
	options?: {
		readonly spillover?: SessionSpilloverR2Port
		readonly now?: () => number
		/** Whether the queued run waits for a running slot of its workspace, which starts it. */
		readonly awaitingAdmission?: () => boolean
	},
) => {
	const now = options?.now ?? Date.now
	const initTs = now()
	const migrationReport = applyMigrations(sql, SESSION_MIGRATIONS, initTs)

	const readMetaAndState = (): InitSessionResult | null => {
		const row = sqlOne(
			sql,
			"SELECT session_id, tenant_id, agent_id, agent_version, environment_id, harness, model, lineage_id, ref_name, harness_home_ref, parent_session_id, state_json, created_at, updated_at FROM session_meta WHERE id = 1",
		)
		if (row === undefined) {
			return null
		}
		return {
			meta: decodeMeta(row),
			state: decodeSessionCoreState(rowString(row, "state_json")),
		}
	}

	// The two never change while the session's row exists.
	let sessionIds: { readonly sessionId: string; readonly tenantId: string } | null = null
	const readSessionIdsOrNull = (): typeof sessionIds => {
		if (sessionIds !== null) {
			return sessionIds
		}
		const row = sqlOne(sql, "SELECT session_id, tenant_id FROM session_meta WHERE id = 1")
		if (row === undefined) {
			return null
		}
		sessionIds = {
			sessionId: rowString(row, "session_id"),
			tenantId: rowString(row, "tenant_id"),
		}
		return sessionIds
	}

	const readSessionIds = (): { readonly sessionId: string; readonly tenantId: string } => {
		const ids = readSessionIdsOrNull()
		if (ids === null) {
			throw new Error("SessionDO has not been initialized")
		}
		return ids
	}

	const forkAttempt = (identity: ForkIdentity) => {
		const row = sqlOne(
			sql,
			"SELECT result_json FROM session_idempotency WHERE key_hash=? AND fingerprint=?",
			identity.key_hash,
			identity.fingerprint,
		)
		if (row === undefined) {
			return "conflict"
		}
		switch (rowString(row, "result_json")) {
			case "{}":
				return "pending"
			case '{"forked":true}':
				return "completed"
			default:
				return "conflict"
		}
	}

	const completeFork = (identity: ForkIdentity) =>
		sqlOne(
			sql,
			`UPDATE session_idempotency SET result_json='{"forked":true}' WHERE key_hash=? AND fingerprint=? AND result_json='{}' RETURNING key_hash`,
			identity.key_hash,
			identity.fingerprint,
		) !== undefined

	/**
	 * Writes a session with its details in one step. A session that is there keeps its own, except a
	 * fork, which has none until its events are in. `opened` is true for the call that wrote them.
	 */
	const initSession = (
		input: Parameters<typeof initialize>[0] & {
			readonly forkIdentity?: ForkIdentity
			readonly idempotency?: ForkIdentity
			readonly details?: Partial<SessionDetailsRecord>
		},
	): InitSessionResult & { readonly opened: boolean } =>
		sql.transaction(() => {
			const { fresh, ...result } = initialize(input)
			const identity = input.forkIdentity ?? input.idempotency
			if (fresh && identity !== undefined) {
				sql.exec(
					"INSERT INTO session_idempotency (key_hash,fingerprint,result_json,created_at) VALUES (?,?,'{}',?)",
					identity.key_hash,
					identity.fingerprint,
					result.meta.createdAt,
				)
			}
			const opened =
				input.details !== undefined &&
				runtimeStore.getDetails().system_context_json ===
					DEFAULT_SESSION_DETAILS.system_context_json
			if (opened) {
				runtimeStore.patchDetails(input.details)
			}
			return { ...result, opened }
		})

	const initialize = (input: {
		readonly sessionId: string
		readonly tenantId: string
		readonly agentId: string
		readonly agentVersion: number
		readonly environmentId: string
		readonly harness: string
		readonly model: string
		readonly lineageId?: string
		readonly refName?: string
		readonly harnessHomeRef?: string
		readonly parentSessionId?: string | null
		readonly limitMicroUsd?: number
		/** The workspace commit the session's machine starts from, when it begins from another's save. */
		readonly headCommitId?: string
	}): InitSessionResult & { readonly fresh: boolean } => {
		const ended = sqlOne(
			sql,
			"SELECT EXISTS (SELECT 1 FROM session_deletion WHERE id = 1) AS deleting, EXISTS (SELECT 1 FROM session_tombstone WHERE id = 1) AS retired",
		)
		if (ended !== undefined && rowNumber(ended, "deleting") !== 0) {
			throw new Error("SessionDO deletion is in progress")
		}
		if (ended !== undefined && rowNumber(ended, "retired") !== 0) {
			throw new Error("SessionDO held a session that was deleted; its ID is not used again")
		}
		const ts = now()
		const lineageId = input.lineageId ?? input.sessionId
		const refName = input.refName ?? "refs/heads/main"
		const harnessHomeRef = input.harnessHomeRef ?? `refs/harness-home/${input.sessionId}`
		const parentSessionId = input.parentSessionId ?? null
		const initial = initialSessionCoreState(
			input.limitMicroUsd === undefined ? undefined : { limitMicroUsd: input.limitMicroUsd },
		)
		const state =
			input.headCommitId === undefined ? initial : { ...initial, headCommitId: input.headCommitId }
		const inserted = sqlOne(
			sql,
			"INSERT INTO session_meta (id, session_id, tenant_id, agent_id, agent_version, environment_id, harness, model, lineage_id, ref_name, harness_home_ref, parent_session_id, state_json, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id",
			input.sessionId,
			input.tenantId,
			input.agentId,
			input.agentVersion,
			input.environmentId,
			input.harness,
			input.model,
			lineageId,
			refName,
			harnessHomeRef,
			parentSessionId,
			JSON.stringify(state),
			ts,
			ts,
		)
		if (inserted === undefined) {
			const existing = readMetaAndState()
			if (existing === null) {
				throw new Error("SessionDO has not been initialized")
			}
			return { ...existing, fresh: false }
		}
		return {
			fresh: true,
			meta: {
				sessionId: input.sessionId,
				tenantId: input.tenantId,
				agentId: input.agentId,
				agentVersion: input.agentVersion,
				environmentId: input.environmentId,
				harness: input.harness,
				model: input.model,
				lineageId,
				refName,
				harnessHomeRef,
				parentSessionId,
				createdAt: ts,
				updatedAt: ts,
			},
			state,
		}
	}

	const getMeta = (): SessionMeta => {
		const row = sqlOne(
			sql,
			"SELECT session_id, tenant_id, agent_id, agent_version, environment_id, harness, model, lineage_id, ref_name, harness_home_ref, parent_session_id, created_at, updated_at FROM session_meta WHERE id = 1",
		)
		if (row === undefined) {
			throw new Error("SessionDO has not been initialized")
		}
		return decodeMeta(row)
	}

	/** What the session settled before its code reported it to the session that started it. */
	const getUnreportedSpend = (): number => {
		const row = sqlOne(sql, "SELECT unreported_micro_usd AS spent FROM session_meta WHERE id = 1")
		return row === undefined ? 0 : rowNumber(row, "spent")
	}

	/**
	 * What to report to the Automation run whose budget holds this session: the spend of a request's turn, or of the
	 * context changes, which belong to no turn. Null when no budget holds the session.
	 */
	const getRunBudgetReport = (
		requestId: string,
		requestTurn: number,
	): SessionRunBudgetReport | null => {
		const turn = isContextChangeRequest(requestId) ? null : requestTurn
		const row = sqlOne(
			sql,
			`SELECT json_extract(NULLIF(d.system_context_json, ''), '$.budget_run_id') AS run_id, json_extract(NULLIF(d.system_context_json, ''), '$.parent_turn') AS parent_turn, m.session_id, (${TURN_OPENER_SQL}) AS opener, COALESCE(SUM(r.cost_micro_usd), 0) AS spent, COALESCE(SUM(r.priced = 0), 0) AS unpriced, COALESCE(SUM(CASE WHEN r.priced = 0 THEN r.reserved_micro_usd END), 0) AS unpriced_spend, COALESCE(SUM(r.priced = 0 AND r.reserved_micro_usd = 0), 0) AS unbounded FROM session_meta m JOIN session_details d ON d.id = 1 LEFT JOIN session_model_requests r ON ${turn === null ? `NOT ${MADE_BY_ITS_TURN}` : `r.turn = ? AND ${MADE_BY_ITS_TURN}`} WHERE m.id = 1 GROUP BY m.id`,
			requestTurn,
			...(turn === null ? [] : [turn]),
		)
		const runId = row === undefined ? null : rowNullableString(row, "run_id")
		return row === undefined || runId === null
			? null
			: {
					runId,
					report: {
						payer_id: `${rowString(row, "session_id")}/${turn ?? "context"}`,
						turn: runBudgetTurn(
							turn,
							rowNullableString(row, "opener"),
							rowNullableNumber(row, "parent_turn"),
						),
						spent_micro_usd: rowNumber(row, "spent"),
						unpriced_requests: rowNumber(row, "unpriced"),
						unpriced_micro_usd:
							rowNumber(row, "unbounded") > 0 ? null : rowNumber(row, "unpriced_spend"),
					},
				}
	}

	const getState = (): SessionCoreState => {
		const row = sqlOne(sql, "SELECT state_json FROM session_meta WHERE id = 1")
		if (row === undefined) {
			throw new Error("SessionDO has not been initialized")
		}
		return decodeSessionCoreState(rowString(row, "state_json"))
	}

	const enqueueOutbox = (
		kind: SessionOutboxItem["kind"],
		payload: unknown,
		ts: number = now(),
	): number => {
		const row = sqlOne(
			sql,
			"INSERT INTO tenant_outbox (kind, payload_json, queued_at, attempts, next_attempt_at, last_error) VALUES (?, ?, ?, 0, ?, NULL) RETURNING seq",
			kind,
			JSON.stringify(payload),
			ts,
			ts,
		)
		if (row === undefined) {
			throw new Error("The outbox row was not stored")
		}
		return rowNumber(row, "seq")
	}

	const deleteOutboxRow = (seq: number): void => {
		sql.exec("DELETE FROM tenant_outbox WHERE seq = ?", seq)
	}

	const recordRunStarted = (runId: string, turn: number, ts: number): void => {
		sql.exec(
			"INSERT INTO runs (run_id, turn, status, stop_reason, started_at, finished_at, last_heartbeat_at) VALUES (?, ?, 'running', NULL, ?, NULL, ?) ON CONFLICT(run_id) DO UPDATE SET turn = excluded.turn, status = 'running', stop_reason = NULL, finished_at = NULL, last_heartbeat_at = excluded.last_heartbeat_at",
			runId,
			turn,
			ts,
			ts,
		)
	}

	const recordRunFinished = (
		runId: string | null,
		status: string,
		stopReason: string | null,
		ts: number,
	): void => {
		if (runId === null) {
			return
		}
		sql.exec(
			"UPDATE runs SET status = ?, stop_reason = ?, finished_at = ?, last_heartbeat_at = ? WHERE run_id = ?",
			status,
			stopReason,
			ts,
			ts,
			runId,
		)
	}

	const replaceStatusSyncOutbox = (
		meta: { readonly sessionId: string; readonly tenantId: string },
		state: SessionCoreState,
		ts: number,
	): void => {
		sql.exec("DELETE FROM tenant_outbox WHERE kind = 'status_sync'")
		enqueueOutbox(
			"status_sync",
			{
				idempotencyKey: `${meta.sessionId}:${state.turn}:${state.status}`,
				workspaceId: meta.tenantId,
				sessionId: meta.sessionId,
				status: state.status,
				turn: state.turn,
				syncedAt: ts,
			} satisfies SessionStatusSyncOutboxPayload,
			ts,
		)
	}

	// A configured run must neither replace earlier settings nor lend its settings to later messages.
	const turnForInput = (
		actor: string | null,
		currentTurn: number,
		contextJson?: string,
		settings?: RunSettings,
	): number => {
		const last = sqlOne(
			sql,
			`SELECT h.left_turn, json_extract(p.payload_json, '$.turn') AS turn, json_extract(e.payload_json, '$.actor') AS actor FROM (SELECT ${LEFT_TURN_COLUMN}) h LEFT JOIN pending_inputs p ON TRUE LEFT JOIN events e ON e.event_id = p.input_id ORDER BY json_extract(p.payload_json, '$.turn') DESC, p.seq DESC LIMIT 1`,
			currentTurn,
		)
		const lastTurn = last === undefined ? null : rowNullableNumber(last, "turn")
		return (settings === undefined || !hasRunSettings(settings)) &&
			last !== undefined &&
			lastTurn !== null &&
			rowNullableString(last, "actor") === actor &&
			!turnHasSettings(
				lastTurn,
				decodeSessionExtendedContext(contextJson ?? runtimeStore.getDetails().system_context_json),
			)
			? lastTurn
			: nextTurn(lastTurn ?? currentTurn, last)
	}

	// A turn that ends with an answer answered the messages that steered it, apart from the late ones: those came
	// after its last model call. The late ones, or all of them when the turn ends without an answer, wait for a later
	// turn in the order they arrived, and their events move to that turn. They go ahead of what already waits when
	// the next waiting turn has the sender of them all. Otherwise they queue as new ones, so that nobody's message
	// overtakes another person's.
	const settleSteeredInputs = (
		stopReason: SessionStopReason | null,
		late: ReadonlyArray<string>,
	): ReadonlyArray<SessionEventRow> => {
		const requeued: Array<SessionEventRow> = []
		const { turn: endedTurn, status } = getState()
		const answered = stopReason === "end_turn" || stopReason === "refusal"
		if (!answered || late.length > 0) {
			const steered = sqlAll(
				sql,
				"SELECT s.input_id, s.payload_json, s.created_at, json_extract(e.payload_json, '$.actor') AS actor FROM steered_inputs s LEFT JOIN events e ON e.event_id = s.input_id ORDER BY s.seq ASC",
			)
			const unread = steered.filter((row) => !answered || late.includes(rowString(row, "input_id")))
			const next = sqlOne(
				sql,
				"SELECT json_extract(p.payload_json, '$.turn') AS turn, json_extract(e.payload_json, '$.actor') AS actor, (SELECT MIN(seq) FROM pending_inputs) AS first_seq FROM pending_inputs p LEFT JOIN events e ON e.event_id = p.input_id ORDER BY json_extract(p.payload_json, '$.turn') ASC, p.seq ASC LIMIT 1",
			)
			const ahead =
				next !== undefined &&
				unread.every((row) => rowNullableString(row, "actor") === rowNullableString(next, "actor"))
					? { turn: rowNumber(next, "turn"), seq: rowNumber(next, "first_seq") - unread.length }
					: undefined
			for (const [index, row] of unread.entries()) {
				const inputId = rowString(row, "input_id")
				const turn = ahead?.turn ?? turnForInput(rowNullableString(row, "actor"), endedTurn)
				sql.exec("UPDATE events SET turn = ? WHERE event_id = ?", turn, inputId)
				sql.exec(
					"INSERT INTO pending_inputs (seq, input_id, payload_json, created_at) VALUES (?, ?, ?, ?)",
					ahead === undefined ? null : ahead.seq + index,
					inputId,
					encodeSessionPendingInputPayload({
						...decodeSessionPendingInputPayload(rowString(row, "payload_json")),
						turn,
					}),
					rowNumber(row, "created_at"),
				)
				if (status !== "terminated") {
					requeued.push(
						markInputInTx(`${inputId}_requeued_${endedTurn}`, endedTurn, {
							type: "user.message_requeued",
							requeued_event_id: inputId,
							turn,
						}),
					)
				}
			}
		}
		sql.exec("DELETE FROM steered_inputs")
		return requeued
	}

	interface StoredState {
		readonly state: SessionCoreState
		readonly sessionId: string
		readonly tenantId: string
		readonly parentSessionId: string | null
	}

	const readStateInTx = (): StoredState => {
		const row = sqlOne(
			sql,
			"SELECT session_id, tenant_id, parent_session_id, state_json FROM session_meta WHERE id = 1",
		)
		if (row === undefined) {
			throw new Error("SessionDO has not been initialized")
		}
		return {
			state: decodeSessionCoreState(rowString(row, "state_json")),
			sessionId: rowString(row, "session_id"),
			tenantId: rowString(row, "tenant_id"),
			parentSessionId: rowNullableString(row, "parent_session_id"),
		}
	}

	// `current` is the state the caller already read in this transaction.
	const applyActionInTx = (
		action: SessionAction,
		atMs?: number,
		current?: StoredState,
	): SessionTransitionResult & { readonly requeued: ReadonlyArray<SessionEventRow> } => {
		const stored = current ?? readStateInTx()
		const before = stored.state
		const transition = reduceSession(before, action)
		const ts = atMs ?? now()
		sql.exec(
			"UPDATE session_meta SET state_json = ?, updated_at = ? WHERE id = 1",
			JSON.stringify(transition.state),
			ts,
		)
		if (transition.turnStarted && transition.state.activeRunId !== null) {
			recordRunStarted(transition.state.activeRunId, transition.state.turn, ts)
		} else if (
			before.status === "paused" &&
			transition.state.status === "running" &&
			transition.state.activeRunId !== null
		) {
			recordRunStarted(transition.state.activeRunId, transition.state.turn, ts)
		} else if (before.status === "running" && transition.state.status !== "running") {
			const runStatus =
				transition.state.status === "paused"
					? "paused"
					: transition.state.status === "terminated"
						? "terminated"
						: "completed"
			recordRunFinished(before.activeRunId, runStatus, transition.state.lastStopReason, ts)
		}
		const requeued =
			before.steered > 0 &&
			(before.status === "running" || before.status === "paused") &&
			transition.state.status !== "running" &&
			transition.state.status !== "paused"
				? settleSteeredInputs(
						transition.state.lastStopReason,
						action.type === "complete_turn" ? (action.lateInputs ?? []) : [],
					)
				: []
		if (action.type === "archive" || transition.state.status === "terminated") {
			forgetReceiptsInTx([
				...listPendingInputs().map(({ inputId }) => inputId),
				...listScheduledInputs().map(({ inputId }) => inputId),
			])
			sql.exec("DELETE FROM pending_inputs")
			sql.exec("DELETE FROM scheduled_inputs")
		}
		if ((transition.state.status === "paused") !== (before.status === "paused")) {
			// Only an older release that takes over the object reads this column.
			sql.exec(
				"UPDATE session_details SET paused = ? WHERE id = 1",
				transition.state.status === "paused" ? 1 : 0,
			)
		}
		if (transition.state.status !== before.status || transition.state.turn !== before.turn) {
			replaceStatusSyncOutbox(
				{ sessionId: stored.sessionId, tenantId: stored.tenantId },
				transition.state,
				ts,
			)
		}
		return { ...transition, requeued }
	}

	const applyAction = (action: SessionAction, atMs?: number): SessionTransitionResult =>
		sql.transaction(() => applyActionInTx(action, atMs))

	const heartbeatRun = (runId: string, atMs?: number): boolean =>
		sql.transaction(() => {
			const state = getState()
			// A turn spend stopped is only waited for: without heartbeats the recovery tick ends one that hangs.
			if (state.status !== "running" || state.activeRunId !== runId || isStoppedBySpend(state)) {
				return false
			}
			const ts = atMs ?? now()
			sql.exec("UPDATE runs SET last_heartbeat_at = ? WHERE run_id = ?", ts, runId)
			return true
		})

	const touchActiveRunHeartbeat = (atMs?: number): number | null =>
		sql.transaction(() => {
			const state = getState()
			if (state.status !== "running" || state.activeRunId === null) {
				return null
			}
			const ts = atMs ?? now()
			sql.exec("UPDATE runs SET last_heartbeat_at = ? WHERE run_id = ?", ts, state.activeRunId)
			return ts
		})

	const getActiveRunHeartbeat = (): ActiveRunHeartbeat | null => {
		const state = getState()
		if (state.status !== "running" || state.activeRunId === null) {
			return null
		}
		const row = sqlOne(
			sql,
			"SELECT run_id, turn, started_at, last_heartbeat_at FROM runs WHERE run_id = ?",
			state.activeRunId,
		)
		if (row === undefined) {
			return null
		}
		return {
			runId: rowString(row, "run_id"),
			turn: rowNumber(row, "turn"),
			startedAt: rowNumber(row, "started_at"),
			lastHeartbeatAt: rowNumber(row, "last_heartbeat_at"),
		}
	}

	/**
	 * Removes what the events route and the runner answer a repeat with, for messages that will never run. Without
	 * it a repeat reads the log, which says so. A message taken back keeps its receipts: a late retry must not
	 * bring it back.
	 */
	const forgetReceiptsInTx = (inputIds: ReadonlyArray<string>): void => {
		if (inputIds.length === 0) {
			return
		}
		const sent = submittedSessionEventId(readSessionIds().sessionId, "evt:")
		for (const inputId of inputIds) {
			if (!inputId.startsWith(sent)) {
				continue
			}
			const receipt = sqlOne(
				sql,
				"DELETE FROM session_idempotency WHERE key_hash = ? RETURNING key_hash",
				`evt:${inputId.slice(sent.length)}`,
			)
			if (receipt !== undefined) {
				sql.exec("DELETE FROM session_idempotency WHERE key_hash = ?", `runner:evt:${inputId}`)
			}
		}
	}

	const listPendingInputs = (hints?: "steering"): ReadonlyArray<PendingInputRow> => {
		const rows = sqlAll(
			sql,
			hints === undefined
				? "SELECT seq, input_id, payload_json, created_at FROM pending_inputs ORDER BY seq ASC"
				: "SELECT p.seq, p.input_id, p.payload_json, p.created_at, e.turn, json_extract(e.payload_json, '$.actor') AS actor FROM pending_inputs p LEFT JOIN events e ON e.event_id = p.input_id AND e.type = 'user.message' ORDER BY p.seq ASC",
		)
		const snapshot = hints === undefined || rows.length === 0 ? null : getSnapshot()
		const target =
			snapshot !== null && acceptsSteering(snapshot)
				? {
						actor: getTurnActor(snapshot.state.turn),
						context: decodeSessionExtendedContext(snapshot.details.system_context_json),
					}
				: null
		return rows.map((row) => {
			const payload = decodeSessionPendingInputPayload(rowString(row, "payload_json"))
			return {
				seq: rowNumber(row, "seq"),
				inputId: rowString(row, "input_id"),
				payload,
				createdAt: rowNumber(row, "created_at"),
				...(hints === undefined
					? {}
					: {
							canSteer:
								target !== null &&
								rowNullableNumber(row, "turn") === payload.turn &&
								rowNullableString(row, "actor") === target.actor &&
								!needsOwnTurn(payload, target.context),
						}),
			}
		})
	}

	const listScheduledInputs = (): ReadonlyArray<ScheduledInputRow> =>
		sqlAll(
			sql,
			"SELECT input_id, scheduled_for, payload_json, created_at, repeat_json FROM scheduled_inputs ORDER BY scheduled_for ASC, created_at ASC",
		).map((row) => ({
			inputId: rowString(row, "input_id"),
			scheduledFor: rowNumber(row, "scheduled_for"),
			repeat: repeatOf(row),
			payload: decodeSessionPendingInputPayload(rowString(row, "payload_json")),
			createdAt: rowNumber(row, "created_at"),
		}))

	const scheduleUserMessage = (input: {
		readonly inputId: string
		readonly text: string
		readonly images: SessionPendingInputPayload["images"]
		readonly eventPayload: unknown
		readonly scheduledFor: number
		readonly repeat?: MessageRepeat | undefined
		readonly maxScheduled: number
		readonly atMs: number
	}): ScheduleUserMessageResult =>
		sql.transaction(() => {
			const snapshot = getSnapshot()
			if (snapshot === null || snapshot.details.deleted) {
				return { status: "not_found" as const }
			}
			const { state, details } = snapshot
			if (details.archived || state.status === "terminated") {
				return { status: "archived" as const }
			}
			const turn = state.turn + 1
			const known =
				sqlOne(
					sql,
					"SELECT 'user.message' AS type, NULL AS turn FROM scheduled_inputs WHERE input_id = ?",
					input.inputId,
				) ?? sqlOne(sql, "SELECT type, turn FROM events WHERE event_id = ?", input.inputId)
			if (known !== undefined) {
				if (rowString(known, "type") !== "user.message") {
					return { status: "conflict" as const }
				}
				return rowNullableNumber(known, "turn") === 0
					? { status: "dropped" as const }
					: { status: "duplicate" as const, turn }
			}
			const counted = sqlOne(sql, "SELECT count(*) AS n FROM scheduled_inputs")
			const count = counted === undefined ? 0 : rowNumber(counted, "n")
			if (count >= input.maxScheduled) {
				return { status: "full" as const, count }
			}
			sql.exec(
				"INSERT INTO scheduled_inputs (input_id, scheduled_for, payload_json, event_json, created_at, repeat_json) VALUES (?, ?, ?, ?, ?, ?)",
				input.inputId,
				input.scheduledFor,
				encodeSessionPendingInputPayload({
					event_id: input.inputId,
					text: input.text,
					images: input.images,
					turn,
				}),
				JSON.stringify(input.eventPayload),
				input.atMs,
				input.repeat === undefined ? null : encodeMessageRepeat(input.repeat),
			)
			return { status: "scheduled" as const, turn }
		})

	const scheduledTime = (inputId: string): number | null => {
		const row = sqlOne(
			sql,
			"SELECT scheduled_for FROM scheduled_inputs WHERE input_id = ?",
			inputId,
		)
		return row === undefined ? null : rowNumber(row, "scheduled_for")
	}

	/** The message a scheduled one was sent as, while it still waits for its turn. */
	const waitingFromSchedule = (inputId: string) => {
		const sentAs = `${inputId}_`
		const waiting = listPendingInputs().find(
			(pending) =>
				pending.inputId === inputId ||
				(pending.inputId.startsWith(sentAs) && !pending.inputId.slice(sentAs.length).includes("_")),
		)
		const event =
			waiting === undefined
				? undefined
				: sqlOne(
						sql,
						"SELECT event_id, payload_json FROM events WHERE event_id = ?",
						waiting.inputId,
					)
		return event === undefined
			? null
			: { eventId: rowString(event, "event_id"), payloadJson: rowString(event, "payload_json") }
	}

	/**
	 * Takes a due message out of the schedule, or moves one that repeats to its next time, and answers
	 * the ID it is sent under. Null when it is not due, or when the one sent before it still waits.
	 */
	const takeDueInTx = (inputId: string, atMs: number) => {
		const row = sqlOne(
			sql,
			"DELETE FROM scheduled_inputs WHERE input_id = ? AND (repeat_json IS NULL OR scheduled_for <= ?) RETURNING scheduled_for, payload_json, event_json, created_at, repeat_json",
			inputId,
			atMs,
		)
		if (row === undefined) {
			return null
		}
		const due = {
			eventId: inputId,
			payload: decodeSessionPendingInputPayload(rowString(row, "payload_json")),
			eventJson: rowString(row, "event_json"),
		}
		const repeat = repeatOf(row)
		if (repeat === null) {
			return due
		}
		const next = upcomingOccurrences(repeat.expression, repeat.timezone, atMs, 1)[0]
		if (next !== undefined) {
			sql.exec(
				"INSERT INTO scheduled_inputs (input_id, scheduled_for, payload_json, event_json, created_at, repeat_json) VALUES (?, ?, ?, ?, ?, ?)",
				inputId,
				next,
				rowString(row, "payload_json"),
				due.eventJson,
				rowNumber(row, "created_at"),
				encodeMessageRepeat(repeat),
			)
		}
		if (waitingFromSchedule(inputId) !== null) {
			return null
		}
		const eventId = `${inputId}_${rowNumber(row, "scheduled_for")}`
		return { ...due, eventId, payload: { ...due.payload, event_id: eventId } }
	}

	/**
	 * Moves a scheduled message whose time has come into the queue, with its user.message event, as
	 * a message sent now while a turn runs would be; the caller drains it when the session is idle.
	 * An idle session forgets why its last turn stopped, since a refusal or spend stop holds back the
	 * messages queued during that turn, not one sent later.
	 */
	const releaseScheduledInput = (inputId: string, atMs: number): SessionEventRow | null =>
		sql.transaction(() => {
			const snapshot = getSnapshot()
			if (
				snapshot === null ||
				snapshot.details.deleted ||
				snapshot.details.archived ||
				snapshot.state.status === "terminated"
			) {
				sql.exec("DELETE FROM scheduled_inputs WHERE input_id = ?", inputId)
				return null
			}
			const before = scheduledTime(inputId)
			const due = takeDueInTx(inputId, atMs)
			if (snapshot.state.status === "idle" && scheduledTime(inputId) !== before) {
				sql.exec(
					"UPDATE session_meta SET state_json = ? WHERE id = 1",
					JSON.stringify({ ...snapshot.state, lastStopReason: null }),
				)
			}
			if (due === null) {
				return null
			}
			const { eventId, payload, eventJson } = due
			const turn = turnForInput(
				actorOf(JSON.parse(eventJson)),
				snapshot.state.turn,
				snapshot.details.system_context_json,
			)
			sql.exec(
				"INSERT INTO pending_inputs (input_id, payload_json, created_at) VALUES (?, ?, ?)",
				eventId,
				encodeSessionPendingInputPayload({ ...payload, turn }),
				atMs,
			)
			const bytes = textEncoder.encode(eventJson).byteLength
			const inserted = sqlOne(
				sql,
				"INSERT INTO events (event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at) VALUES (?, ?, 'user.message', ?, NULL, ?, NULL, ?) RETURNING seq",
				eventId,
				turn,
				eventJson,
				bytes,
				atMs,
			)
			return inserted === undefined
				? null
				: {
						seq: rowNumber(inserted, "seq"),
						eventId,
						turn,
						type: "user.message",
						payloadJson: eventJson,
						spilloverR2Key: null,
						bytes,
						commitId: null,
						createdAt: atMs,
					}
		})

	/**
	 * Writes one call of an imported conversation as events of turn 0, before the session's first
	 * turn, and seeds that turn's conversation with what fits of it. A call already taken answers
	 * as it did; one that disagrees with it is refused.
	 */
	const importHistory = (input: {
		readonly append: boolean
		readonly cursor: number
		readonly fingerprint: string
		readonly summary: string | null
		readonly messages: ReadonlyArray<{
			readonly eventId: string
			readonly role: "user" | "assistant"
			readonly text: string
			readonly payloadJson: string
			readonly atMs: number
		}>
	}): ImportHistoryResult =>
		sql.transaction(() => {
			const snapshot = getSnapshot()
			if (snapshot === null || snapshot.details.deleted) {
				return { status: "not_found" as const }
			}
			const taken = sqlOne(
				sql,
				"SELECT fingerprint, next_cursor FROM history_imports WHERE cursor = ?",
				input.cursor,
			)
			if (taken !== undefined) {
				return rowString(taken, "fingerprint") === input.fingerprint
					? { status: "repeated" as const, imported: rowNumber(taken, "next_cursor") }
					: { status: "contradicts" as const }
			}
			if (snapshot.details.archived || snapshot.state.status === "terminated") {
				return { status: "archived" as const }
			}
			if (
				snapshot.state.turn !== 0 ||
				snapshot.state.status !== "idle" ||
				sqlOne(sql, "SELECT 1 AS queued FROM pending_inputs LIMIT 1") !== undefined
			) {
				return { status: "has_turns" as const }
			}
			const last = sqlOne(
				sql,
				"SELECT COALESCE(MAX(next_cursor), 0) AS imported FROM history_imports",
			)
			const imported = last === undefined ? 0 : rowNumber(last, "imported")
			if (!input.append && imported > 0) {
				return { status: "contradicts" as const }
			}
			if (input.append && (imported === 0 || input.cursor !== imported)) {
				return { status: "out_of_order" as const, imported }
			}
			const previous = sqlOne(
				sql,
				"SELECT created_at AS at, type FROM events WHERE turn = 0 AND type IN ('user.message', 'agent.message') AND json_extract(payload_json, '$.imported') = 1 ORDER BY seq DESC LIMIT 1",
			)
			const firstAt = input.messages[0]?.atMs
			if (
				input.append &&
				previous !== undefined &&
				firstAt !== undefined &&
				firstAt < rowNumber(previous, "at")
			) {
				return { status: "before_previous" as const }
			}
			for (const message of input.messages) {
				sql.exec(
					"INSERT INTO events (event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at) VALUES (?, 0, ?, ?, NULL, ?, NULL, ?)",
					message.eventId,
					message.role === "user" ? "user.message" : "agent.message",
					message.payloadJson,
					textEncoder.encode(message.payloadJson).byteLength,
					message.atMs,
				)
			}
			const first = sqlOne(sql, "SELECT summary FROM history_imports WHERE cursor = 0")
			const summary =
				input.append && first !== undefined ? rowNullableString(first, "summary") : input.summary
			const ext = decodeSessionExtendedContext(snapshot.details.system_context_json)
			sql.exec(
				"UPDATE session_details SET system_context_json = ? WHERE id = 1",
				JSON.stringify({
					...ext,
					published: importedPublished({
						summary,
						kept: input.append ? (ext.published ?? []) : [],
						openUser:
							input.append &&
							previous !== undefined &&
							rowString(previous, "type") === "user.message",
						messages: input.messages,
					}),
					seed_published: true,
				}),
			)
			const next = input.cursor + input.messages.length
			sql.exec(
				"INSERT INTO history_imports (cursor, fingerprint, next_cursor, summary) VALUES (?, ?, ?, ?)",
				input.cursor,
				input.fingerprint,
				next,
				input.append ? null : input.summary,
			)
			return { status: "imported" as const, imported: next }
		})

	const countPendingInputs = (): number => {
		const row = sqlOne(sql, "SELECT COUNT(*) AS count FROM pending_inputs")
		return row === undefined ? 0 : rowNumber(row, "count")
	}

	// A late steer can join a configured turn but never owns its settings. Older queues can have
	// several original messages with no record of which supplied the settings, so keep their cap.
	const removeWaitingInput = (inputId: string, turn: number): void => {
		sql.exec("DELETE FROM pending_inputs WHERE input_id = ?", inputId)
		const original = sqlOne(
			sql,
			`SELECT p.input_id FROM pending_inputs p JOIN events e ON e.event_id = p.input_id
			 WHERE e.turn = ? AND NOT EXISTS (
			   SELECT 1 FROM events r WHERE r.seq > e.seq AND r.type = 'user.message_requeued'
			     AND json_extract(r.payload_json, '$.requeued_event_id') = p.input_id
			 ) LIMIT 1`,
			turn,
		)
		if (original !== undefined) {
			return
		}
		sql.exec(
			"UPDATE session_details SET system_context_json = json_remove(system_context_json, ?, ?, ?, ?) WHERE id = 1",
			`$.output_contracts."${turn}"`,
			`$.verify_steps."${turn}"`,
			`$.replay_calls."${turn}"`,
			`$.run_spend_limits."${turn}"`,
		)
	}

	const storeRunSettings = (settings: RunSettings, turn: number, currentTurn: number): void => {
		const { output, verify, replay, run_spend_limit_micro_usd: limit } = settings
		if (!hasRunSettings(settings)) {
			return
		}
		const context = decodeSessionExtendedContext(runtimeStore.getDetails().system_context_json)
		const withSetting = <A>(
			byTurn: Readonly<Record<string, A>> | undefined,
			setting: A | undefined,
		): Readonly<Record<string, A>> | undefined =>
			setting === undefined
				? byTurn
				: {
						...Object.fromEntries(
							Object.entries(byTurn ?? {}).filter(([key]) => Number(key) >= currentTurn),
						),
						[String(turn)]: setting,
					}
		runtimeStore.patchDetails({
			system_context_json: JSON.stringify({
				...context,
				output_contracts: withSetting(context.output_contracts, output),
				verify_steps: withSetting(context.verify_steps, verify),
				replay_calls: withSetting(context.replay_calls, replay),
				run_spend_limits: withSetting(context.run_spend_limits, limit),
			}),
		})
	}

	/** The messages that wait for a running slot. One queued before the last turn began lost its place to that turn. */
	const queuedInputs = (): ReadonlyArray<PendingInputRow> => {
		const waiting = listPendingInputs()
		if (waiting.length === 0) {
			return []
		}
		const { sessionId } = readSessionIds()
		const marks = waiting.map(({ inputId }) => queuedInputEventId(sessionId, inputId))
		const marked = new Set(
			sqlAll(
				sql,
				"SELECT event_id FROM events WHERE turn = ? AND event_id IN (SELECT value FROM json_each(?))",
				getState().turn,
				JSON.stringify(marks),
			).map((row) => rowString(row, "event_id")),
		)
		return waiting.filter((_, index) => marked.has(marks[index] ?? ""))
	}

	/** When the first message that waits for a running slot has waited its hour; null when none does. */
	const admissionExpiresAt = (): number | null => {
		const queued = queuedInputs()
		return queued.length === 0
			? null
			: Math.min(...queued.map(({ createdAt }) => createdAt)) + ADMISSION_WAIT_MS
	}

	/**
	 * Drops the messages that waited their hour for a running slot, and records it in the same commit. A dropped
	 * message stays in the log at turn 0, which no run has: the next turn is not its sender's.
	 */
	const dropLateInputs = (nowMs: number): SessionEventRow | null =>
		sql.transaction(() => {
			const { status, turn } = getState()
			const late =
				status === "idle"
					? queuedInputs().filter(({ createdAt }) => createdAt + ADMISSION_WAIT_MS <= nowMs)
					: []
			const [first] = late
			if (first === undefined) {
				return null
			}
			for (const { inputId, payload } of late) {
				removeWaitingInput(inputId, payload.turn)
				sql.exec("UPDATE events SET turn = 0 WHERE event_id = ?", inputId)
			}
			forgetReceiptsInTx(late.map(({ inputId }) => inputId))
			const kept = new Set(listPendingInputs().map(({ payload }) => payload.turn))
			for (const { inputId, payload } of late) {
				const left = payload.turn
				if (kept.has(left)) {
					continue
				}
				// Keeps the number from the next message, whose run would answer to the dropped one's ID.
				if (left > 1) {
					sql.exec(
						"UPDATE events SET turn = ? WHERE event_id = ?",
						left,
						queuedInputEventId(readSessionIds().sessionId, inputId),
					)
				}
			}
			const { sessionId, tenantId } = readSessionIds()
			const evalRunId = sqlOne(
				sql,
				"SELECT json_extract(metadata_json, '$.eval_run_id') AS id FROM session_details WHERE id = 1 AND json_valid(metadata_json)",
			)?.["id"]
			if (typeof evalRunId === "string") {
				enqueueOutbox(
					"eval_settlement",
					{
						workspaceId: tenantId,
						sessionId,
						evalRunId,
						dropped: late.map(({ inputId }) => inputId),
					} satisfies typeof EvalSettlementOutboxPayload.Type,
					nowMs,
				)
			}
			return markInputInTx(
				submittedSessionEventId(sessionId, `admission-timeout:${first.inputId}`),
				turn,
				{
					type: "session.error",
					turn,
					error: {
						type: ERROR_CODES.admissionTimeout,
						message: `${late.length} message(s) waited ${ADMISSION_WAIT_MS / 60_000} minutes for a running slot and were dropped: ${late.map(({ inputId }) => inputId).join(", ")}.`,
						retry_status: { type: "exhausted" },
					},
				},
			)
		})

	/**
	 * Lets the waiting messages start when one of them was sent after the last turn ended, as a new message does.
	 * One sent while that turn ran stays held by how the turn ended.
	 */
	const releaseHeldInputs = (): void => {
		const state = getState()
		sql.exec(
			"UPDATE session_meta SET state_json = ? WHERE id = 1 AND EXISTS (SELECT 1 FROM pending_inputs p JOIN events e ON e.event_id = p.input_id WHERE e.seq > (SELECT MAX(seq) FROM events WHERE turn = ? AND type = 'session.status_idle'))",
			JSON.stringify({ ...state, lastStopReason: null }),
			state.turn,
		)
	}

	const markInputInTx = (
		eventId: string,
		turn: number,
		payload: { readonly type: string; readonly [field: string]: Schema.Json },
	): SessionEventRow => {
		const payloadJson = JSON.stringify(payload)
		const row = sqlOne(
			sql,
			"INSERT INTO events (event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?) RETURNING seq, event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at",
			eventId,
			turn,
			payload.type,
			payloadJson,
			textEncoder.encode(payloadJson).byteLength,
			Math.floor(now()),
		)
		if (row === undefined) {
			throw new Error(`The event ${eventId} was not recorded.`)
		}
		return decodeEventRow(row)
	}

	const steerPendingInput = (inputId: string, turn: number): SessionEventRow | null =>
		sql.transaction(() => {
			const state = getState()
			if (state.status !== "running" || state.turn !== turn) {
				return null
			}
			const queued = sqlOne(
				sql,
				"DELETE FROM pending_inputs WHERE input_id = ? RETURNING payload_json, created_at",
				inputId,
			)
			if (queued === undefined) {
				return null
			}
			sql.exec(
				"INSERT INTO steered_inputs (input_id, payload_json, created_at) VALUES (?, ?, ?)",
				inputId,
				rowString(queued, "payload_json"),
				rowNumber(queued, "created_at"),
			)
			sql.exec("UPDATE events SET turn = ? WHERE event_id = ?", turn, inputId)
			applyActionInTx({ type: "input_steered" }, now())
			// The mark holds the number the message leaves. A message the turn did not answer waits again, and may
			// steer a later one, so its mark names the turn.
			const { turn: left } = decodeSessionPendingInputPayload(rowString(queued, "payload_json"))
			return markInputInTx(`${inputId}_steered_${turn}`, left, {
				type: "user.message_steered",
				steered_event_id: inputId,
				turn,
			})
		})

	const cancelPendingInput = async (inputId: string): Promise<PendingInputCancellation> => {
		const scheduled = sqlOne(
			sql,
			"DELETE FROM scheduled_inputs WHERE input_id = ? RETURNING input_id",
			inputId,
		)
		if (scheduled !== undefined) {
			return { type: "unscheduled" }
		}
		const cancelled = sql.transaction(() => {
			const queued = sqlOne(
				sql,
				"SELECT json_extract(payload_json, '$.turn') AS turn FROM pending_inputs WHERE input_id = ?",
				inputId,
			)
			if (queued === undefined) {
				return undefined
			}
			const turn = rowNumber(queued, "turn")
			removeWaitingInput(inputId, turn)
			const event = sqlOne(
				sql,
				"DELETE FROM events WHERE event_id = ? AND type = 'user.message' RETURNING spillover_r2_key",
				inputId,
			)
			return {
				row: markInputInTx(`${inputId}_cancelled`, turn, {
					type: "user.message_cancelled",
					cancelled_event_id: inputId,
				}),
				spilloverKey: event === undefined ? null : rowNullableString(event, "spillover_r2_key"),
			}
		})
		if (cancelled === undefined) {
			return { type: "gone" }
		}
		if (cancelled.spilloverKey !== null) {
			await bestEffortDeleteSpillover(options?.spillover, [cancelled.spilloverKey])
		}
		return { type: "taken_back", mark: cancelled.row }
	}

	const patchSettingsInTx = (patch: SessionSettingsPatch, change: SessionContextChange): void => {
		const {
			mcp_server_credentials,
			model_spend_limit_micro_usd,
			workspace_model,
			refused_agent_update,
		} = change
		runtimeStore.patchDetails({
			...patch,
			system_context_json: JSON.stringify({
				...decodeSessionExtendedContext(runtimeStore.getDetails().system_context_json),
				...(mcp_server_credentials === undefined ? {} : { mcp_server_credentials }),
				...(model_spend_limit_micro_usd === undefined
					? {}
					: { model_spend_limit_micro_usd: model_spend_limit_micro_usd ?? undefined }),
				...(workspace_model === undefined ? {} : { workspace_model: workspace_model ?? undefined }),
				...(refused_agent_update === undefined ? {} : { refused_agent_update }),
			}),
		})
	}

	const patchSettings = (patch: SessionSettingsPatch, change: SessionContextChange): void =>
		sql.transaction(() => patchSettingsInTx(patch, change))

	const moveAgentVersion = (move: AgentVersionMove): AgentVersionMoveResult =>
		sql.transaction(() => {
			const snapshot = getSnapshot()
			if (snapshot === null) {
				return { type: "ended" }
			}
			const { meta, state, details } = snapshot
			if (details.archived || details.deleted || state.status === "terminated") {
				return { type: "ended" }
			}
			if (state.status !== "idle" || state.pendingActionCallIds.length > 0) {
				return { type: "busy" }
			}
			if (
				meta.agentVersion !== move.from ||
				JSON.stringify(decodeSessionResourcesJson(details.resources_json)) !== move.from_resources
			) {
				return { type: "superseded" }
			}
			sql.exec(
				"UPDATE session_meta SET agent_version = ?, harness = ?, model = ?, updated_at = ? WHERE id = 1",
				move.to,
				move.harness,
				move.model,
				now(),
			)
			patchSettingsInTx(move.patch, move.context)
			const payload = {
				type: "session.agent_updated",
				from_version: move.from,
				to_version: move.to,
				removed_resources: move.removed_resources,
			}
			const payloadJson = JSON.stringify(payload)
			return {
				type: "moved",
				event: insertEvent(
					{
						eventId: submittedSessionEventId(meta.sessionId, `agent-updated:${getLatestSeq() + 1}`),
						turn: state.turn,
						type: payload.type,
						payload,
					},
					payloadJson,
					textEncoder.encode(payloadJson).byteLength,
					null,
				),
			}
		})

	/** The agent version in force at an event: the one the next move left, or the session's own when none followed. */
	const agentVersionAt = (seq: number): number => {
		const next = sqlOne(
			sql,
			"SELECT json_extract(payload_json, '$.from_version') AS version FROM events WHERE seq > ? AND type = 'session.agent_updated' ORDER BY seq ASC LIMIT 1",
			seq,
		)
		return next === undefined ? getMeta().agentVersion : rowNumber(next, "version")
	}

	const recordSubagentSession = (sessionId: string, turn: number): void =>
		sql.transaction(() => subagentSpend.assign(sessionId, turn, runSpendLimitInTx(turn)))

	const listSubagentSessions = (): ReadonlyArray<SubagentSessionRow> =>
		sqlAll(sql, "SELECT session_id, turn FROM subagent_sessions ORDER BY seq ASC").map((row) => ({
			sessionId: rowString(row, "session_id"),
			turn: rowNumber(row, "turn"),
		}))

	// A tool result's machine time, or the time since the turn last started running when a status
	// event stops it; a stop while already stopped (parked for an answer, queued) adds none.
	const timeUsageOf = (
		input: EventInput,
		seq: number,
		ts: number,
	):
		| {
				readonly meter: "machine" | "agent"
				readonly durationMs: number
				readonly ownerTurn: number | null
		  }
		| undefined => {
		const machine = decodeEventMachineTime(input.payload)
		if (machine._tag === "Some") {
			const { duration_ms, setup_ms = 0 } = machine.value.machine
			return duration_ms + setup_ms > 0
				? {
						meter: "machine",
						durationMs: duration_ms + setup_ms,
						// An API request is recorded against the latest turn even when that turn has ended.
						ownerTurn:
							input.type === "session.machine_used" && machine.value.reason === "request"
								? null
								: input.turn,
					}
				: undefined
		}
		if (input.type !== "session.status_idle" && input.type !== "session.status_terminated") {
			return undefined
		}
		const previous = sqlOne(
			sql,
			"SELECT type, created_at FROM events WHERE seq < ? AND type IN ('session.status_running', 'session.status_idle', 'session.status_terminated') ORDER BY seq DESC LIMIT 1",
			seq,
		)
		if (previous === undefined || rowString(previous, "type") !== "session.status_running") {
			return undefined
		}
		const durationMs = Math.round(ts - rowNumber(previous, "created_at"))
		return durationMs > 0 ? { meter: "agent", durationMs, ownerTurn: input.turn } : undefined
	}

	type EventInput = {
		readonly eventId: string
		readonly automationId?: string
		readonly turn: number
		readonly type: string
		readonly payload: unknown
		readonly commitId?: string | null
		readonly runOutput?: TurnOutput
		readonly runVerification?: RunVerification
		readonly runTiming?: HarnessTurnTiming
		readonly systemMessage?: { readonly text: string; readonly length: number }
	}

	const appendEvent = async (input: EventInput): Promise<SessionEventRow> => {
		const { append } = await prepareEvent(input)
		const { systemMessage } = input
		if (systemMessage === undefined) {
			return append()
		}
		return sql.transaction(() => {
			const isNew =
				sqlOne(sql, "SELECT seq FROM events WHERE event_id = ?", input.eventId) === undefined
			if (isNew) {
				const context = decodeSessionExtendedContext(runtimeStore.getDetails().system_context_json)
				runtimeStore.patchDetails({
					system_context_json: JSON.stringify({
						...context,
						system_messages: [...(context.system_messages ?? []), systemMessage.text],
						system_context_length: (context.system_context_length ?? 0) + systemMessage.length,
					}),
				})
			}
			return append()
		})
	}

	// Stage large payloads before entering a local transaction.
	const prepareEvent = async (input: EventInput, uniqueUpload = false) => {
		const rawJson = JSON.stringify(input.payload)
		const rawBytes = textEncoder.encode(rawJson)
		let payloadJson = rawJson
		let spilloverR2Key: string | null = null
		if (rawBytes.byteLength > MAX_INLINE_TOOL_RESULT_BYTES && options?.spillover !== undefined) {
			const existing = sqlOne(
				sql,
				"SELECT seq, event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at FROM events WHERE event_id = ?",
				input.eventId,
			)
			if (existing !== undefined) {
				return { append: () => decodeEventRow(existing), stagedKey: null }
			}
			const ids = readSessionIds()
			const objectId = uniqueUpload ? crypto.randomUUID() : input.eventId
			spilloverR2Key = `${sessionSpilloverPrefix(ids.tenantId, ids.sessionId)}${objectId}.json`
			await options.spillover.put(spilloverR2Key, rawBytes)
			const decodedMeta = decodeSpilloverMetaFields(input.payload)
			const metaFields = decodedMeta._tag === "Some" ? decodedMeta.value : {}
			payloadJson = JSON.stringify({
				...metaFields,
				spilled: true,
				spillover_r2_key: spilloverR2Key,
				original_bytes: rawBytes.byteLength,
				preview: rawJson.slice(0, 2048),
			})
		}
		return {
			append: (turn = input.turn) =>
				insertEvent({ ...input, turn }, payloadJson, rawBytes.byteLength, spilloverR2Key),
			stagedKey: spilloverR2Key,
		}
	}

	/** Whether a summary replaced a part of the context: a turn asks on after it only when the summary was written. */
	const summarizedDuring = (turn: number): boolean =>
		sqlOne(
			sql,
			`SELECT 1 AS summarized FROM session_model_requests AS summary WHERE summary.turn = ? AND summary.status = 'settled' AND substr(summary.request_id, 1, 8) = 'compact_' AND ${MADE_BY_ITS_TURN} AND EXISTS (SELECT 1 FROM session_model_requests AS next WHERE next.turn = summary.turn AND next.rowid > summary.rowid AND substr(next.request_id, 1, 8) != 'compact_') LIMIT 1`,
			turn,
		) !== undefined

	const turnSpend = (turn: number) => {
		// The bare total_tokens is that of the row MAX picks, the turn's last request but for the `compact_` ones, by which Pi summarizes a full context.
		const row = sqlOne(
			sql,
			`SELECT COALESCE(SUM(cost_micro_usd), 0) AS cost, COALESCE(SUM(status = 'settled' AND priced = 0), 0) AS unpriced, COALESCE(SUM(status = 'started'), 0) AS open, MAX(CASE WHEN status = 'settled' AND total_tokens > 0 AND substr(request_id, 1, 8) != 'compact_' THEN rowid END) AS last, total_tokens AS used, CASE WHEN json_valid(pricing_json) THEN json_extract(pricing_json, '$.window_tokens') END AS window_tokens FROM session_model_requests WHERE turn = ? AND ${MADE_BY_ITS_TURN}`,
			turn,
		)
		if (row === undefined) {
			return { cost: { micro_usd: null, unpriced_requests: 0, settled: true } }
		}
		const unpriced = rowNumber(row, "unpriced")
		return {
			cost: {
				micro_usd: unpriced > 0 ? null : rowNumber(row, "cost"),
				unpriced_requests: unpriced,
				settled: rowNumber(row, "open") === 0,
			},
			...(rowNullableNumber(row, "last") === null
				? {}
				: {
						context: {
							used_tokens: rowNumber(row, "used"),
							window_tokens: rowNullableNumber(row, "window_tokens"),
							compacted: summarizedDuring(turn),
						},
					}),
		}
	}

	/** An interrupt takes back the word of ended processes that still waits for a turn. */
	const dropWaitingWakes = (): void => {
		sql.exec(
			"DELETE FROM scheduled_inputs WHERE json_extract(event_json, '$.process_wakes') IS NOT NULL",
		)
		const queued = sqlAll(
			sql,
			"SELECT p.input_id FROM pending_inputs p JOIN events e ON e.event_id = p.input_id WHERE json_extract(e.payload_json, '$.process_wakes') IS NOT NULL",
		)
		for (const row of queued) {
			const inputId = rowString(row, "input_id")
			sql.exec("DELETE FROM pending_inputs WHERE input_id = ?", inputId)
			sql.exec("UPDATE events SET turn = 0 WHERE event_id = ?", inputId)
		}
	}

	const insertEvent = (
		input: EventInput,
		preparedJson: string,
		preparedBytes: number,
		spilloverR2Key: string | null,
	): SessionEventRow => {
		const payloadJson =
			input.type === "session.status_idle"
				? JSON.stringify({
						...JSON.parse(preparedJson),
						...turnSpend(input.turn),
					})
				: preparedJson
		const bytes =
			payloadJson === preparedJson ? preparedBytes : textEncoder.encode(payloadJson).byteLength
		const ts = now()
		const commitId = input.commitId ?? null
		const inserted = sqlOne(
			sql,
			"INSERT INTO events (event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at, automation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING RETURNING seq",
			input.eventId,
			input.turn,
			input.type,
			payloadJson,
			spilloverR2Key,
			bytes,
			commitId,
			ts,
			input.automationId ?? null,
		)
		if (inserted !== undefined) {
			if (input.type === "user.interrupt") {
				dropWaitingWakes()
			}
			if (
				input.type === "session.status_idle" ||
				(input.type === "session.status_terminated" && turnOpenBefore(rowNumber(inserted, "seq")))
			) {
				storeSettledRun(input.turn, input.runOutput, input.runVerification, input.runTiming)
			}
			const seq = rowNumber(inserted, "seq")
			const time = timeUsageOf(input, seq, ts)
			if (time !== undefined) {
				const ids = sqlOne(
					sql,
					`SELECT session_id, tenant_id, agent_id,
(SELECT CASE WHEN count(*)=count(automation_id) AND min(automation_id)=max(automation_id) THEN min(automation_id) END
FROM events WHERE turn=? AND type='user.message') AS owner
FROM session_meta WHERE id=1`,
					time.ownerTurn,
				)
				if (ids !== undefined) {
					const automationId = rowNullableString(ids, "owner")
					enqueueOutbox(
						"time_usage",
						{
							eventId: input.eventId,
							workspaceId: rowString(ids, "tenant_id"),
							sessionId: rowString(ids, "session_id"),
							agentId: rowString(ids, "agent_id"),
							...(automationId === null ? {} : { automationId }),
							meter: time.meter,
							durationMs: time.durationMs,
							occurredAt: ts,
						} satisfies SessionTimeUsageOutboxPayload,
						ts,
					)
				}
			}
			return {
				seq,
				eventId: input.eventId,
				turn: input.turn,
				type: input.type,
				payloadJson,
				spilloverR2Key,
				bytes,
				commitId,
				createdAt: ts,
			}
		}
		const existing = sqlOne(
			sql,
			"SELECT seq, event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at FROM events WHERE event_id = ?",
			input.eventId,
		)
		if (existing === undefined) {
			throw new Error(`Event ${input.eventId} missing after insert`)
		}
		return decodeEventRow(existing)
	}

	/**
	 * Strictly paginated event reader (Invariant #1: long-session bounds).
	 * Caps both row count (<= 200) and inline byte budget (<= 4 MiB) per call.
	 */
	const listEvents = (options?: {
		readonly afterSeq?: number
		readonly turn?: number
		readonly limit?: number
		readonly maxBytes?: number
		readonly order?: "asc" | "desc"
		readonly types?: ReadonlyArray<string>
	}): SessionEventPage => {
		const order = options?.order ?? "asc"
		const limit = Math.max(1, Math.min(MAX_EVENT_PAGE_LIMIT, Math.floor(options?.limit ?? 100)))
		const maxBytes = options?.maxBytes ?? MAX_EVENT_PAGE_BYTES
		const conditions: Array<string> = []
		const params: Array<string | number | null> = []
		if (options?.afterSeq !== undefined) {
			conditions.push(order === "desc" ? "seq < ?" : "seq > ?")
			params.push(options.afterSeq)
		} else if (order === "asc") {
			conditions.push("seq > ?")
			params.push(0)
		}
		if (options?.turn !== undefined) {
			conditions.push("turn = ?")
			params.push(options.turn)
		}
		if (options?.types !== undefined && options.types.length > 0) {
			conditions.push("type IN (SELECT value FROM json_each(?))")
			params.push(JSON.stringify(options.types))
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
		const dir = order === "desc" ? "DESC" : "ASC"
		const { data: page, hasMore } = takeEventPage(
			sql.exec(
				`SELECT seq, event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at FROM events ${where} ORDER BY seq ${dir} LIMIT ?`,
				...params,
				limit + 1,
			),
			limit,
			maxBytes,
		)
		const last = page.at(-1)
		return {
			data: page,
			nextAfterSeq: hasMore && last !== undefined ? last.seq : null,
			hasMore,
		}
	}

	// --- Event archive ---
	// A settled turn older than the turns kept inline moves its heavy events to one R2 object; each
	// row stays as the event's index and is read back from the object on demand.
	// `archived_through_turn` keeps the search from rereading every older turn each time.
	const archivableTurns = (lastTurn: number): ReadonlyArray<number> =>
		sqlAll(
			sql,
			`SELECT DISTINCT e.turn AS turn FROM events e JOIN run_records r ON r.turn = e.turn WHERE e.turn > (SELECT archived_through_turn FROM session_meta WHERE id = 1) AND e.turn <= ? AND e.archive_r2_key IS NULL AND e.spillover_r2_key IS NULL AND e.type IN (${ARCHIVED_TYPES_SQL}) ORDER BY e.turn ASC LIMIT ?`,
			lastTurn,
			MAX_ARCHIVED_TURNS_PER_CALL,
		).map((row) => rowNumber(row, "turn"))

	const archiveTurn = async (turn: number, spillover: SessionSpilloverR2Port): Promise<number> => {
		const rows = sqlAll(
			sql,
			`SELECT seq, payload_json FROM events WHERE turn = ? AND archive_r2_key IS NULL AND spillover_r2_key IS NULL AND type IN (${ARCHIVED_TYPES_SQL}) ORDER BY seq ASC`,
			turn,
		).map((row) => ({ seq: rowNumber(row, "seq"), payload_json: rowString(row, "payload_json") }))
		const first = rows[0]
		if (first === undefined) {
			return 0
		}
		const ids = readSessionIds()
		const key = `${sessionSpilloverPrefix(ids.tenantId, ids.sessionId)}archive/turn-${turn}-${first.seq}.json`
		await spillover.put(key, new TextEncoder().encode(JSON.stringify({ events: rows })))
		return sql.transaction(() => {
			let archived = 0
			for (const row of rows) {
				const changed = sqlOne(
					sql,
					"UPDATE events SET payload_json = ?, archive_r2_key = ? WHERE seq = ? AND archive_r2_key IS NULL RETURNING seq",
					ARCHIVED_PAYLOAD_JSON,
					key,
					row.seq,
				)
				archived += changed === undefined ? 0 : 1
			}
			return archived
		})
	}

	/**
	 * Moves the heavy events of settled turns older than the newest `keepTurns` to R2, a few turns
	 * at a time. Answers how many events moved; zero once nothing is left to move.
	 */
	const archiveTurns = async (keepTurns: number): Promise<number> => {
		const spillover = options?.spillover
		if (spillover === undefined || getDeletionMarker() !== null) {
			return 0
		}
		const lastTurn = getState().turn - keepTurns
		const turns = archivableTurns(lastTurn)
		let archived = 0
		for (const turn of turns) {
			archived += await archiveTurn(turn, spillover)
		}
		const through =
			turns.length < MAX_ARCHIVED_TURNS_PER_CALL ? lastTurn : (turns.at(-1) ?? lastTurn)
		sql.exec(
			"UPDATE session_meta SET archived_through_turn = ? WHERE id = 1 AND archived_through_turn < ?",
			through,
			through,
		)
		return archived
	}

	/** Puts back the payloads of archived events, reading each turn's object once. */
	const restoreArchived = async (
		rows: ReadonlyArray<SessionEventRow>,
	): Promise<ReadonlyArray<SessionEventRow>> => {
		const archived = rows.filter((row) => row.payloadJson === ARCHIVED_PAYLOAD_JSON)
		const spillover = options?.spillover
		if (archived.length === 0 || spillover === undefined) {
			return rows
		}
		const wanted = new Set(archived.map((row) => row.seq))
		const keys = new Map(
			sqlAll(
				sql,
				"SELECT seq, archive_r2_key FROM events WHERE seq BETWEEN ? AND ? AND archive_r2_key IS NOT NULL",
				Math.min(...wanted),
				Math.max(...wanted),
			)
				.map((row) => [rowNumber(row, "seq"), rowString(row, "archive_r2_key")] as const)
				.filter(([seq]) => wanted.has(seq)),
		)
		const payloads = new Map<number, string>()
		for (const key of new Set(keys.values())) {
			const bytes = await spillover.get(key)
			if (bytes === null) {
				throw new Error(`Missing archived events object "${key}"`)
			}
			for (const event of decodeArchivedTurn(new TextDecoder().decode(bytes)).events) {
				payloads.set(event.seq, event.payload_json)
			}
		}
		return rows.map((row) => {
			const payloadJson = keys.has(row.seq) ? payloads.get(row.seq) : undefined
			return payloadJson === undefined ? row : { ...row, payloadJson }
		})
	}

	/** Puts back the payloads of events too large for their row. One whose object is gone keeps its preview. */
	const restoreSpilled = async (
		rows: ReadonlyArray<SessionEventRow>,
	): Promise<ReadonlyArray<SessionEventRow>> => {
		const spillover = options?.spillover
		if (spillover === undefined) {
			return rows
		}
		const payloads = new Map<number, string>()
		await runBoundedR2(rows, async ({ seq, spilloverR2Key }) => {
			const bytes = spilloverR2Key === null ? null : await spillover.get(spilloverR2Key)
			if (bytes !== null) {
				payloads.set(seq, new TextDecoder().decode(bytes))
			}
		})
		return rows.map((row) => ({ ...row, payloadJson: payloads.get(row.seq) ?? row.payloadJson }))
	}

	/** A page of events with the payloads stored apart read back. */
	const readEvents = async (
		listOptions?: Parameters<typeof listEvents>[0],
	): Promise<SessionEventPage> => {
		const page = listEvents(listOptions)
		return { ...page, data: await restoreSpilled(await restoreArchived(page.data)) }
	}

	const getLatestSeq = (): number => {
		const row = sqlOne(sql, "SELECT COALESCE(MAX(seq), 0) AS latest FROM events")
		return row === undefined ? 0 : rowNumber(row, "latest")
	}

	// One read of a turn's events. A status_running event reopens a paused turn, and a terminated event after the
	// turn already ended (archiving an idle session) does not change how it ended.
	const summarizeTurn = (turn: number): SessionRunRecord => {
		const calls = new Map<string, SessionRunToolCall>()
		let firstSeq: number | null = null
		let lastSeq: number | null = null
		let startedAt: number | null = null
		let settledBy: SessionEventRow | null = null
		let message: SessionEventRow | null = null
		let error: SessionEventRow | null = null
		let lastSucceeded: SessionRunToolCall | null = null
		let actor: string | null | undefined
		for (const row of sqlAll(sql, TURN_EVENTS_SQL, turn)) {
			const seq = rowNumber(row, "seq")
			const type = rowString(row, "type")
			const event = rowNullableString(row, "payload_json") === null ? null : decodeEventRow(row)
			firstSeq ??= seq
			lastSeq = seq
			if (type === "user.message") {
				actor = actor === undefined ? rowNullableString(row, "actor") : actor
			} else if (type === "session.status_running") {
				startedAt ??= rowNumber(row, "created_at")
				settledBy = null
			} else if (type === "session.status_idle") {
				settledBy = event
			} else if (type === "session.status_terminated") {
				settledBy = settledBy === null || pausedBy(settledBy) ? event : settledBy
			} else if (type === "agent.message") {
				message = event
			} else if (type === "session.error") {
				error = event
			} else {
				const toolUseId = rowNullableString(row, "tool_use_id")
				const known = toolUseId === null ? undefined : calls.get(toolUseId)
				if (toolUseId === null) {
					continue
				} else if (type.endsWith("_use")) {
					if (known === undefined) {
						calls.set(toolUseId, {
							type,
							toolUseId,
							name: rowNullableString(row, "name") ?? "",
							serverName: rowNullableString(row, "server_name"),
							isError: null,
						})
					}
				} else if (known !== undefined) {
					const answered = { ...known, isError: rowNullableNumber(row, "is_error") === 1 }
					calls.set(toolUseId, answered)
					if (!answered.isError) {
						lastSucceeded = answered
					}
				}
			}
		}
		return {
			turn,
			status: settledBy === null ? "running" : pausedBy(settledBy) ? "paused" : "settled",
			firstSeq,
			lastSeq: settledBy?.seq ?? lastSeq,
			startedAt,
			settledBy,
			message,
			error,
			toolCalls: [...calls.values()].slice(0, MAX_SESSION_RUN_TOOL_CALLS),
			toolCallCount: calls.size,
			actor: actor ?? null,
			lastSucceeded,
		}
	}

	const enqueueRunSummary = (
		run: SessionRunRecord,
		timing: HarnessTurnTiming | undefined,
		corrected = false,
	): void => {
		const meta = sqlOne(
			sql,
			"SELECT m.session_id, m.tenant_id, m.agent_id, m.agent_version, CASE WHEN json_valid(d.metadata_json) THEN json_extract(d.metadata_json, '$.eval_run_id') END AS eval_run_id, CASE WHEN json_valid(d.metadata_json) THEN json_extract(d.metadata_json, '$.parent_session_id') END AS subagent_parent, json_extract(NULLIF(d.system_context_json, ''), '$.ends_run_id') AS ends_run_id FROM session_meta m LEFT JOIN session_details d ON d.id = m.id WHERE m.id = 1",
		)
		const settledBy = run.settledBy
		if (meta === undefined || settledBy === null) {
			return
		}
		// The index reads a run's stop reason as the wire gives it, so a person's interrupt is end_turn.
		const stopReason = interruptedByUser(settledBy.payloadJson)
			? "end_turn"
			: decodeStopReasonType(settledBy.payloadJson)
		const spent = sqlOne(
			sql,
			`SELECT COALESCE(SUM(cost_micro_usd), 0) AS cost, COALESCE(SUM(priced = 0), 0) AS unpriced, COALESCE(SUM(input_tokens - cache_read_tokens - cache_write_5m_tokens - cache_write_1h_tokens), 0) AS uncached_input, COALESCE(SUM(output_tokens), 0) AS output FROM session_model_requests WHERE turn = ? AND ${MADE_BY_ITS_TURN}`,
			run.turn,
		)
		const sessionId = rowString(meta, "session_id")
		const candidate = runHandoffCandidate(run)
		const evalRunId = meta["eval_run_id"]
		const parentSessionId = meta["subagent_parent"]
		const endsRunId = run.turn === 1 ? meta["ends_run_id"] : undefined
		enqueueOutbox(
			"run_summary",
			{
				runId: sessionRunId(sessionId, run.turn),
				...(typeof evalRunId === "string" ? { evalRunId } : {}),
				...(typeof parentSessionId === "string" ? { parentSessionId } : {}),
				...(typeof endsRunId === "string" ? { endsRunId } : {}),
				workspaceId: rowString(meta, "tenant_id"),
				sessionId,
				agentId: rowString(meta, "agent_id"),
				agentVersion: corrected ? agentVersionAt(settledBy.seq) : rowNumber(meta, "agent_version"),
				turn: run.turn,
				status: sessionRunStatus(run, stopReason ?? undefined),
				stopReason,
				errorType:
					run.error === null
						? null
						: (Option.getOrUndefined(decodeErrorType(run.error.payloadJson))?.error.type ?? null),
				costMicroUsd: spent === undefined ? 0 : rowNumber(spent, "cost"),
				unpricedRequests: spent === undefined ? 0 : rowNumber(spent, "unpriced"),
				inputTokens: spent === undefined ? 0 : rowNumber(spent, "uncached_input"),
				outputTokens: spent === undefined ? 0 : rowNumber(spent, "output"),
				toolCalls: run.toolCallCount,
				startedAt: run.startedAt,
				finishedAt: settledBy.createdAt,
				firstTokenMs: timing?.first_token_ms ?? null,
				firstToolMs: timing?.first_tool_ms ?? null,
				...(candidate === undefined ? {} : { handoffCandidate: candidate }),
				actor: run.actor ?? null,
				...(corrected ? { corrected } : {}),
			} satisfies SessionRunSummaryOutboxPayload,
			settledBy.createdAt,
		)
	}

	const storeSettledRun = (
		turn: number,
		output?: TurnOutput,
		verification?: RunVerification,
		timing?: HarnessTurnTiming,
	): void => {
		// A session ended before its first turn ran none.
		if (turn < 1) {
			return
		}
		const run = summarizeTurn(turn)
		if (run.status === "settled") {
			enqueueRunSummary(run, timing)
			sql.exec(
				"INSERT INTO run_records (turn, record_json) VALUES (?, ?) ON CONFLICT(turn) DO UPDATE SET record_json = excluded.record_json",
				turn,
				JSON.stringify({
					...run,
					...(output === undefined ? {} : { output }),
					...(verification === undefined ? {} : { verification }),
				}),
			)
		}
	}

	// Ending a session settles a run only when its turn was still open: a turn that had ended (in this
	// session, or in the session a fork copied it from) was settled then, or never ran here.
	const turnOpenBefore = (seq: number): boolean => {
		const status = sqlOne(
			sql,
			"SELECT type, json_extract(payload_json, '$.stop_reason.type') AS stop_reason FROM events WHERE seq < ? AND type IN ('session.status_running', 'session.status_idle', 'session.status_terminated') ORDER BY seq DESC LIMIT 1",
			seq,
		)
		return (
			status !== undefined &&
			(rowString(status, "type") === "session.status_running" ||
				rowNullableString(status, "stop_reason") === "requires_action")
		)
	}

	// A turn a fork copied before it ended never runs in the fork, so its run is stored as stopped.
	const storeCutRuns = (lastTurn: number, firstCutTurn: number): void => {
		for (let turn = firstCutTurn; turn <= lastTurn; turn += 1) {
			const run = summarizeTurn(turn)
			if (!neverStarted(run, getState())) {
				sql.exec(
					"INSERT INTO run_records (turn, record_json) VALUES (?, ?) ON CONFLICT(turn) DO UPDATE SET record_json = excluded.record_json",
					turn,
					JSON.stringify({ ...run, status: "stopped" }),
				)
			}
		}
	}

	// The actor of the turn's first message, without reading the rest of the turn.
	const TURN_OPENER_SQL =
		"SELECT event_id FROM events WHERE turn = ? AND type = 'user.message' ORDER BY seq ASC LIMIT 1"
	const TURN_ACTOR_SQL =
		"SELECT json_extract(payload_json, '$.actor') AS actor FROM events WHERE turn = ? AND type = 'user.message' ORDER BY seq ASC LIMIT 1"
	// Whom a turn's usage counts for. Never who may answer in it: a subagent's message has no author.
	const TURN_USAGE_ACTOR_SQL =
		"SELECT COALESCE(json_extract(payload_json, '$.actor'), json_extract(payload_json, '$.started_for')) FROM events WHERE turn = ? AND type = 'user.message' ORDER BY seq ASC LIMIT 1"
	const resultTakenBy = (turn: number): ResultTaker | null => {
		if (
			sqlOne(
				sql,
				"SELECT 1 AS owned FROM events WHERE turn = ? AND type = 'user.message' AND automation_id IS NOT NULL LIMIT 1",
				turn,
			) !== undefined
		) {
			return "automation"
		}
		return subagentParent() === null ? null : "parent"
	}

	/**
	 * Which turn in a row, since the last message of anyone, the end of a process would start. Null when it may start
	 * none: enough started already, someone interrupted the session during the turn that started the process or since,
	 * or an automation or a parent agent took that turn's result.
	 */
	const nextProcessWake = (turn: number): number | null => {
		const interrupted = sqlOne(
			sql,
			"SELECT 1 AS stopped FROM events WHERE turn >= ? AND type = 'user.interrupt' LIMIT 1",
			turn,
		)
		if (interrupted !== undefined || resultTakenBy(turn) !== null) {
			return null
		}
		const row = sqlOne(
			sql,
			"SELECT MAX(wakes) AS wakes FROM (SELECT json_extract(payload_json, '$.process_wakes') AS wakes FROM (SELECT payload_json FROM events WHERE type = 'user.message' ORDER BY seq DESC LIMIT 1) UNION ALL SELECT json_extract(event_json, '$.process_wakes') FROM scheduled_inputs)",
		)
		const wakes = ((row === undefined ? null : rowNullableNumber(row, "wakes")) ?? 0) + 1
		return wakes > MAX_PROCESS_WAKES ? null : wakes
	}

	const getTurnActor = (turn: number): string | null => {
		const opening = sqlOne(sql, TURN_ACTOR_SQL, turn)
		return opening === undefined ? null : rowNullableString(opening, "actor")
	}

	const getTurnOpener = (turn: number): string | null => {
		const row = sqlOne(sql, TURN_OPENER_SQL, turn)
		return row === undefined ? null : rowString(row, "event_id")
	}

	/** The first turn with a message: 1, or a later one when the messages of every turn before it were taken back. */
	const getFirstTurn = (): number => {
		const row = sqlOne(
			sql,
			"SELECT MIN(turn) AS turn FROM events WHERE turn > 0 AND type = 'user.message'",
		)
		return (row === undefined ? null : rowNullableNumber(row, "turn")) ?? 1
	}

	const queuedRun = (turn: number, state: SessionCoreState): SessionRunRecord | null => {
		const bounds = sqlOne(
			sql,
			"SELECT MIN(seq) AS first_seq, MAX(seq) AS last_seq FROM events WHERE turn = ? AND type = 'user.message'",
			turn,
		)
		const firstSeq = bounds === undefined ? null : rowNullableNumber(bounds, "first_seq")
		if (firstSeq === null) {
			return null
		}
		const queued: SessionRunRecord = {
			turn,
			status: "queued",
			firstSeq,
			lastSeq: bounds === undefined ? null : rowNullableNumber(bounds, "last_seq"),
			startedAt: null,
			settledBy: null,
			message: null,
			error: null,
			toolCalls: [],
			toolCallCount: 0,
			actor: getTurnActor(turn),
		}
		if (state.status !== "terminated") {
			const stop = state.lastStopReason
			return state.status !== "idle" ||
				isAutoDrainableStopReason(stop) ||
				options?.awaitingAdmission?.() === true
				? queued
				: { ...queued, heldBy: stop }
		}
		// Ending the session drops the messages still waiting for a turn, so their run stops without starting.
		const ended = sqlOne(
			sql,
			"SELECT seq, event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at FROM events WHERE turn = ? AND type = 'session.status_terminated' ORDER BY seq DESC LIMIT 1",
			state.turn,
		)
		return {
			...queued,
			status: "stopped",
			settledBy: ended === undefined ? null : decodeEventRow(ended),
		}
	}

	/** Every message given this turn was taken back before it started, so no run has it. */
	const neverStarted = (run: SessionRunRecord, state: SessionCoreState): boolean =>
		run.startedAt === null && queuedRun(run.turn, state) === null

	const storedRuns = (from: number, to: number): Map<number, SessionRunRecord> =>
		new Map(
			sqlAll(
				sql,
				"SELECT turn, record_json FROM run_records WHERE turn BETWEEN ? AND ?",
				Math.min(from, to),
				Math.max(from, to),
			).map((row) => [rowNumber(row, "turn"), decodeStoredRun(rowString(row, "record_json"))]),
		)

	const readRun = (
		turn: number,
		state: SessionCoreState,
		stored?: Map<number, SessionRunRecord>,
	): SessionRunRecord | null => {
		if (!Number.isSafeInteger(turn) || turn < 1) {
			return null
		}
		if (turn > state.turn) {
			return queuedRun(turn, state)
		}
		const live = turn === state.turn && (state.status === "running" || state.status === "paused")
		const settled = live ? undefined : (stored ?? storedRuns(turn, turn)).get(turn)
		if (settled !== undefined) {
			return settled
		}
		const run = summarizeTurn(turn)
		if (!live && neverStarted(run, state)) {
			return null
		}
		if (live) {
			return state.status === "running" ? running(run) : run
		}
		// The latest turn's settle event is still being written.
		return turn === state.turn && run.status !== "settled"
			? running(run)
			: { ...run, status: "settled" }
	}

	/** Reads one turn as a run, or null when the session has no such turn. */
	const getRun = (turn: number): SessionRunRecord | null => {
		const snapshot = getSnapshot()
		return snapshot === null ? null : readRun(turn, snapshot.state)
	}

	const commitSavedBy = (lastTurn: number): string | null => {
		const row = sqlOne(
			sql,
			"SELECT commit_id FROM steps WHERE kind = ? AND turn <= ? AND commit_id IS NOT NULL ORDER BY turn DESC, step_seq DESC LIMIT 1",
			WORKSPACE_COMMIT_STEP,
			lastTurn,
		)
		return row === undefined ? null : rowNullableString(row, "commit_id")
	}

	/**
	 * The workspace commits a turn started from and ended with: the same when it saved no change,
	 * and a fork's starting commit for the turns it copied.
	 */
	const getRunCommits = (turn: number): SessionRunCommits => {
		const before = commitSavedBy(turn - 1)
		return {
			lineageId: getMeta().lineageId,
			// A fork may fall back to its inherited head for diffs. Only an explicit pre-turn save is a reusable checkout.
			cloneCommitId: turn === getFirstTurn() ? before : null,
			fromCommitId: before ?? getState().headCommitId,
			toCommitId: commitSavedBy(turn) ?? getState().headCommitId,
		}
	}

	/** Keep every event for timing. Project unwanted payloads out before restoring archives. */
	const readTurnEvents = async (
		turn: number,
		payloadTypes?: ReadonlyArray<string>,
	): Promise<ReadonlyArray<SessionEventRow>> => {
		const payload =
			payloadTypes === undefined
				? "payload_json"
				: `CASE WHEN type IN (${payloadTypes.map(() => "?").join(", ")}) THEN payload_json ELSE '{}' END AS payload_json`
		const rows = await restoreArchived(
			sqlAll(
				sql,
				`SELECT seq, event_id, turn, type, ${payload}, spillover_r2_key, bytes, commit_id, created_at FROM events WHERE turn = ? ORDER BY seq ASC`,
				...(payloadTypes ?? []),
				turn,
			).map(decodeEventRow),
		)
		// A caller that names payload types reads the kept fields of an event stored apart, not its content.
		return payloadTypes === undefined ? restoreSpilled(rows) : rows
	}

	/** Reads the run that holds a submitted event: a message carried into a later turn reads as that turn. */
	const getRunForEvent = (eventId: string): SessionRunRecord | null => {
		const row = sqlOne(sql, "SELECT turn FROM events WHERE event_id = ?", eventId)
		return row === undefined ? null : getRun(rowNumber(row, "turn"))
	}

	// Messages that ended with their session wait in no queue, so the log says which turn they were given.
	const newestRunTurn = (state: SessionCoreState): number => {
		const last = sqlOne(
			sql,
			"SELECT MAX(turn) AS turn FROM events WHERE turn > ? AND type = 'user.message'",
			state.turn,
		)
		return (last === undefined ? null : rowNullableNumber(last, "turn")) ?? state.turn
	}

	const listRuns = (options?: {
		readonly afterTurn?: number
		readonly limit?: number
		readonly order?: "asc" | "desc"
		/** Only the runs that were, or were not, handed off through these tools. */
		readonly handedOff?: { readonly value: boolean; readonly tools: ReadonlyArray<string> }
	}): SessionRunPage => {
		const snapshot = getSnapshot()
		if (snapshot === null) {
			return { data: [], nextAfterTurn: null }
		}
		const state = snapshot.state
		const order = options?.order ?? "asc"
		const limit = Math.max(1, Math.min(MAX_SESSION_RUN_PAGE_SIZE, Math.floor(options?.limit ?? 20)))
		const newest = newestRunTurn(state)
		const step = order === "asc" ? 1 : -1
		const first =
			options?.afterTurn === undefined ? (order === "asc" ? 1 : newest) : options.afterTurn + step
		const inRange = (turn: number) => turn >= 1 && turn <= newest
		const filter = options?.handedOff
		if (filter !== undefined) {
			const data: Array<SessionRunRecord> = []
			let turn = first
			for (
				let scanned = 0;
				inRange(turn) && data.length < limit && scanned < MAX_SESSION_RUN_FILTER_SCAN;
				scanned += limit
			) {
				const stored = storedRuns(turn, turn + step * (limit - 1))
				for (let read = 0; read < limit && inRange(turn) && data.length < limit; read += 1) {
					const run = readRun(turn, state, stored)
					if (run !== null && runHandedOff(run, filter.tools) === filter.value) {
						data.push(run)
					}
					turn += step
				}
			}
			return { data, nextAfterTurn: inRange(turn) ? turn - step : null }
		}
		const turns: Array<number> = []
		for (let turn = first; inRange(turn) && turns.length < limit; turn += step) {
			turns.push(turn)
		}
		const last = turns.at(-1)
		if (last === undefined) {
			return { data: [], nextAfterTurn: null }
		}
		const stored = storedRuns(first, last)
		const data = turns.flatMap((turn) => readRun(turn, state, stored) ?? [])
		return { data, nextAfterTurn: inRange(last + step) ? last : null }
	}

	/**
	 * Records a versioned step in SessionDO AFTER committing workspace files in RepoLineageDO.
	 */
	const recordStep = async (input: {
		readonly runId: string
		readonly turn: number
		readonly kind: string
		readonly commitId?: string | null
		readonly payload: unknown
		readonly compactionSummary?: string | null
		readonly stepSchemaVersion?: number
	}): Promise<JournalStepSummary> => {
		const stepSchemaVersion = input.stepSchemaVersion ?? CURRENT_STEP_SCHEMA_VERSION
		const rawJson = JSON.stringify(input.payload)
		const rawBytes = textEncoder.encode(rawJson)
		let payloadJson = rawJson
		let spilloverR2Key: string | null = null
		const ts = now()
		if (rawBytes.byteLength > MAX_INLINE_TOOL_RESULT_BYTES && options?.spillover !== undefined) {
			const ids = readSessionIds()
			spilloverR2Key = `${sessionSpilloverPrefix(ids.tenantId, ids.sessionId)}step-${input.runId}-${ts}-${crypto.randomUUID()}.json`
			await options.spillover.put(spilloverR2Key, rawBytes)
			payloadJson = JSON.stringify({
				spilled: true,
				spillover_r2_key: spilloverR2Key,
				original_bytes: rawBytes.byteLength,
			})
		}
		const commitId = input.commitId ?? null
		const compactionSummary = input.compactionSummary ?? null
		try {
			return sql.transaction(() => {
				// A workspace commit saves the turn's files for forks; it is not one of the turn's steps.
				if (input.kind !== WORKSPACE_COMMIT_STEP) {
					applyActionInTx({ type: "step_recorded", commitId })
				}
				const inserted = sqlOne(
					sql,
					"INSERT INTO steps (run_id, turn, step_schema_version, kind, commit_id, payload_json, spillover_r2_key, compaction_summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING step_seq",
					input.runId,
					input.turn,
					stepSchemaVersion,
					input.kind,
					commitId,
					payloadJson,
					spilloverR2Key,
					compactionSummary,
					ts,
				)
				if (inserted === undefined) {
					throw new Error("Step missing after insert")
				}
				return {
					stepSeq: rowNumber(inserted, "step_seq"),
					turn: input.turn,
					stepSchemaVersion,
					kind: input.kind,
					commitId,
					payloadJson,
					compactionSummary,
				}
			})
		} catch (error) {
			if (spilloverR2Key !== null) {
				await bestEffortDeleteSpillover(options?.spillover, [spilloverR2Key])
			}
			throw error
		}
	}

	const endedTurnAt = (cutoffSeq: number): number => {
		const status = sqlOne(
			sql,
			"SELECT turn, type, json_extract(payload_json, '$.stop_reason.type') AS stop_reason FROM events WHERE seq <= ? AND type IN ('session.status_running', 'session.status_idle', 'session.status_terminated') ORDER BY seq DESC LIMIT 1",
			cutoffSeq,
		)
		if (status === undefined) {
			return 0
		}
		const turn = rowNumber(status, "turn")
		const waiting =
			rowString(status, "type") === "session.status_running" ||
			rowNullableString(status, "stop_reason") === "requires_action"
		return waiting ? Math.max(0, turn - 1) : turn
	}

	/**
	 * Paginated fork snapshot at `atSeq`: exports a bounded slice of events (<= 200 rows and
	 * <= 4 MiB inline JSON) at or before `cutoffSeq`, plus the latest `commit_id` and `turn`
	 * recorded at or before `cutoffSeq` without buffering the full event log in RAM.
	 */
	const exportForkSnapshot = (
		atSeq?: number,
		exportOptions?: SessionForkExportOptions,
	): SessionForkSnapshot => {
		const meta = getMeta()
		const cutoffSeq = atSeq ?? getLatestSeq()
		const afterSeq = exportOptions?.afterSeq ?? 0
		const limit = Math.max(
			1,
			Math.min(MAX_EVENT_PAGE_LIMIT, Math.floor(exportOptions?.limit ?? MAX_EVENT_PAGE_LIMIT)),
		)
		const maxBytes = exportOptions?.maxBytes ?? MAX_EVENT_PAGE_BYTES
		const { data: page, hasMore } = takeEventPage(
			sql.exec(
				"SELECT seq, event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at FROM events WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?",
				afterSeq,
				cutoffSeq,
				limit + 1,
			),
			limit,
			maxBytes,
		)
		const last = page.at(-1)

		const turnRow = sqlOne(
			sql,
			"WITH RECURSIVE later(turn) AS (SELECT MAX(turn) FROM events UNION ALL SELECT (SELECT MAX(turn) FROM events WHERE turn < later.turn) FROM later WHERE (SELECT MIN(seq) FROM events WHERE turn = later.turn) > ?) SELECT COALESCE(turn, 0) AS max_turn FROM later ORDER BY turn ASC LIMIT 1",
			cutoffSeq,
		)
		const turnAtSeq = turnRow === undefined ? 0 : rowNumber(turnRow, "max_turn")
		const commitRow = sqlOne(
			sql,
			"SELECT commit_id FROM events WHERE seq <= ? AND commit_id IS NOT NULL ORDER BY seq DESC LIMIT 1",
			cutoffSeq,
		)
		let commitIdAtSeq: string | null =
			commitRow === undefined ? null : rowNullableString(commitRow, "commit_id")
		if (commitIdAtSeq === null && turnAtSeq > 0) {
			// A cut before the end of the log, inside a turn, takes that turn's saves made by the cut event, not the
			// ones the rest of the turn made. A turn that ended by the cut keeps all its saves, the one made after its
			// end included.
			const cutRow =
				cutoffSeq < getLatestSeq() && endedTurnAt(cutoffSeq) < turnAtSeq
					? sqlOne(
							sql,
							"SELECT created_at FROM events WHERE seq <= ? ORDER BY seq DESC LIMIT 1",
							cutoffSeq,
						)
					: undefined
			const stepCommit = sqlOne(
				sql,
				"SELECT commit_id FROM steps WHERE commit_id IS NOT NULL AND (turn < ? OR (turn = ? AND created_at <= ?)) ORDER BY step_seq DESC LIMIT 1",
				turnAtSeq,
				turnAtSeq,
				cutRow === undefined ? Number.MAX_SAFE_INTEGER : rowNumber(cutRow, "created_at"),
			)
			commitIdAtSeq = stepCommit === undefined ? null : rowNullableString(stepCommit, "commit_id")
		}
		const imported =
			afterSeq === 0 && cutoffSeq > 0
				? sqlOne(sql, "SELECT summary FROM history_imports WHERE cursor = 0")
				: undefined
		const summary = imported === undefined ? null : rowNullableString(imported, "summary")
		return {
			...(summary === null ? {} : { importSummary: summary }),
			events: page,
			commitIdAtSeq,
			turnAtSeq,
			endedTurnAtSeq: endedTurnAt(cutoffSeq),
			lineageId: meta.lineageId,
			cutoffSeq,
			latestSeq: getLatestSeq(),
			nextAfterSeq: hasMore && last !== undefined ? last.seq : null,
			hasMore,
		}
	}

	// A turn the fork cut while it ran, or while it waited for answers, ends in the fork's log as
	// stopped by the runtime, as its run says.
	const closeCutTurn = (): void => {
		const status = sqlOne(
			sql,
			"SELECT turn, type, json_extract(payload_json, '$.stop_reason.type') AS stop_reason FROM events WHERE type IN ('session.status_running', 'session.status_idle', 'session.status_terminated') ORDER BY seq DESC LIMIT 1",
		)
		if (
			status === undefined ||
			(rowString(status, "type") !== "session.status_running" &&
				rowNullableString(status, "stop_reason") !== "requires_action")
		) {
			return
		}
		const turn = rowNumber(status, "turn")
		const payloadJson = JSON.stringify({
			type: "session.status_idle",
			turn,
			stop_reason: { type: "interrupted" },
		})
		sql.exec(
			"INSERT INTO events (event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at) VALUES (?, ?, 'session.status_idle', ?, NULL, ?, NULL, ?) ON CONFLICT(event_id) DO NOTHING",
			sessionEventId(readSessionIds().sessionId, `fork_cut_${turn}`),
			turn,
			payloadJson,
			payloadJson.length,
			now(),
		)
	}

	const canImportForkChunk = (appendChunk: boolean): boolean => {
		const state = getState()
		if (state.turn > 0 || state.status !== "idle" || state.headCommitId !== null) {
			return false
		}
		if (sqlOne(sql, "SELECT 1 AS has_run FROM runs LIMIT 1") !== undefined) {
			return false
		}
		if (!appendChunk && sqlOne(sql, "SELECT 1 AS has_event FROM events LIMIT 1") !== undefined) {
			return false
		}
		return true
	}

	const importForkEvents = async (
		events: ReadonlyArray<SessionEventRow>,
		headCommitId: string | null,
		importOptions?: ImportForkEventsOptions,
	): Promise<void> => {
		const appendChunk = importOptions?.appendChunk === true
		const finalize = importOptions?.finalize !== false
		if (!canImportForkChunk(appendChunk)) {
			return
		}
		const ids = readSessionIds()
		const targetPrefix = sessionSpilloverPrefix(ids.tenantId, ids.sessionId)
		const copies: Array<{
			readonly eventId: string
			readonly sourceKey: string
			readonly targetKey: string
		}> = []
		const preparedEvents = events.map((event) => {
			if (event.spilloverR2Key === null) {
				return event
			}
			const targetKey = event.spilloverR2Key.startsWith(targetPrefix)
				? event.spilloverR2Key
				: `${targetPrefix}${event.eventId}.json`
			if (event.spilloverR2Key !== targetKey) {
				copies.push({
					eventId: event.eventId,
					sourceKey: event.spilloverR2Key,
					targetKey,
				})
			}
			return {
				...event,
				spilloverR2Key: targetKey,
				payloadJson: rewriteSpilloverPayloadJson(event.payloadJson, targetKey),
			}
		})

		const copiedKeys: Array<string> = []
		if (copies.length > 0) {
			const spillover = options?.spillover
			if (spillover === undefined) {
				throw new Error(
					`Spillover R2 storage is required to fork spilled event ${copies[0]?.eventId ?? "unknown"}`,
				)
			}
			try {
				await runBoundedR2(copies, async (copy) => {
					const bytes = await spillover.get(copy.sourceKey)
					if (bytes === null) {
						throw new Error(
							`Missing spillover R2 object "${copy.sourceKey}" while forking event ${copy.eventId}`,
						)
					}
					await spillover.put(copy.targetKey, bytes)
					copiedKeys.push(copy.targetKey)
				})
			} catch (error) {
				await bestEffortDeleteSpillover(spillover, copiedKeys)
				throw error
			}
		}

		let committed: boolean
		try {
			committed = sql.transaction(() => {
				if (!canImportForkChunk(appendChunk)) {
					return false
				}
				for (const event of preparedEvents) {
					sql.exec(
						"INSERT INTO events (event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING",
						event.eventId,
						event.turn,
						event.type,
						event.payloadJson,
						event.spilloverR2Key,
						event.bytes,
						event.commitId,
						event.createdAt,
					)
				}
				if (finalize) {
					const state = getState()
					const maxTurnRow = sqlOne(sql, "SELECT COALESCE(MAX(turn), 0) AS max_turn FROM events")
					const maxImportedTurn = maxTurnRow === undefined ? 0 : rowNumber(maxTurnRow, "max_turn")
					const nextTurn = Math.max(state.turn, maxImportedTurn, importOptions?.turnAtSeq ?? 0)
					sql.exec(
						"UPDATE session_meta SET state_json = ?, updated_at = ? WHERE id = 1",
						JSON.stringify({ ...state, turn: nextTurn, headCommitId }),
						now(),
					)
					const firstCutTurn = endedTurnAt(getLatestSeq()) + 1
					closeCutTurn()
					storeCutRuns(nextTurn, firstCutTurn)
				}
				return true
			})
		} catch (error) {
			await bestEffortDeleteSpillover(options?.spillover, copiedKeys)
			throw error
		}
		if (!committed) {
			await bestEffortDeleteSpillover(options?.spillover, copiedKeys)
		}
	}

	// --- Tenant Outbox ---
	const enqueueUsageSettlement = (input: {
		readonly requestId: string
		readonly model: string
		readonly inputTokens: number
		readonly outputTokens: number
		readonly costMicroUsd: number | null
		readonly settledAt: number
	}): void => {
		const row = sqlOne(sql, "SELECT session_id, tenant_id, agent_id FROM session_meta WHERE id = 1")
		if (row === undefined) {
			throw new Error("SessionDO has not been initialized")
		}
		enqueueOutbox("usage_settlement", {
			requestId: input.requestId,
			workspaceId: rowString(row, "tenant_id"),
			sessionId: rowString(row, "session_id"),
			agentId: rowString(row, "agent_id"),
			model: input.model,
			inputTokens: input.inputTokens,
			outputTokens: input.outputTokens,
			totalTokens: input.inputTokens + input.outputTokens,
			costMicroUsd: input.costMicroUsd,
			settledAt: input.settledAt,
		} satisfies SessionUsageSettlementOutboxPayload)
	}

	const nextOutboxAttemptAt = () => {
		const row = sqlOne(
			sql,
			"SELECT next_attempt_at FROM tenant_outbox ORDER BY next_attempt_at LIMIT 1",
		)
		return row === undefined ? null : rowNumber(row, "next_attempt_at")
	}

	const countPendingOutbox = (): number => {
		const remRow = sqlOne(sql, "SELECT COUNT(*) AS count FROM tenant_outbox")
		return remRow === undefined ? 0 : rowNumber(remRow, "count")
	}

	const countDeliverableTimeUsage = (stuckAttempts: number): number => {
		const row = sqlOne(
			sql,
			"SELECT COUNT(*) AS count FROM tenant_outbox WHERE kind IN ('time_usage', 'machine_usage') AND attempts < ?",
			stuckAttempts,
		)
		return row === undefined ? 0 : rowNumber(row, "count")
	}

	// Trace export is optional, and an eval settlement tried once only asks a busy grader again. Every
	// other kind, including one from a newer release, requires acknowledgement before the only copy can be erased.
	const blocksErasure = () =>
		sqlOne(
			sql,
			"SELECT 1 FROM tenant_outbox WHERE kind NOT IN ('trace_export', 'eval_settlement') OR attempts < CASE kind WHEN 'trace_export' THEN ? ELSE 1 END LIMIT 1",
			TRACE_EXPORT_ATTEMPTS_BEFORE_ERASURE,
		) !== undefined

	const sampleTenantOutbox = (
		nowMs: number,
	): ReadonlyArray<DeliverySample & { kind: SessionOutboxItem["kind"] | "session" }> => {
		try {
			const rows = sqlAll(
				sql,
				"SELECT kind, queued_at, next_attempt_at, claim_id FROM tenant_outbox ORDER BY next_attempt_at LIMIT ?",
				MAX_OUTBOX_FLUSH_BATCH,
			)
			if (rows.length === 0) {
				return [{ kind: "session", state: "empty", failure: "none", ageMs: 0, overdueMs: 0 }]
			}
			return rows.map((row) => {
				const dueAt = rowNumber(row, "next_attempt_at")
				return {
					kind: outboxKindOf(rowString(row, "kind")),
					state:
						dueAt <= nowMs
							? "due"
							: rowNullableString(row, "claim_id") === null
								? "delayed"
								: "in_flight",
					failure: "none",
					...deliveryTiming(rowNumber(row, "queued_at"), dueAt, nowMs),
				}
			})
		} catch {
			return [{ kind: "session", state: "unknown", failure: "persistence", ageMs: 0, overdueMs: 0 }]
		}
	}
	const runEventTypes = (turn: number): ReadonlySet<string> =>
		new Set(
			sqlAll(sql, "SELECT DISTINCT type FROM events WHERE turn=?", turn).map((row) =>
				rowString(row, "type"),
			),
		)

	const claimedRun = (turn: number | null): Pick<SessionOutboxItem, "run"> => {
		const run = turn === null ? null : getRun(turn)
		return run === null ? {} : { run: { events: runEventTypes(run.turn), output: run.output } }
	}

	const flushTenantOutbox = (
		deliver: (item: SessionOutboxItem) => Promise<void>,
		nowMs: number = now(),
		options?: {
			readonly observe?: (item: SessionOutboxItem, sample: DeliverySample) => void
			readonly onStuck?: (item: SessionOutboxItem, error: unknown, attempts: number) => void
		},
	): Promise<OutboxFlushResult> =>
		drainSqlOutbox<SessionOutboxItem>({
			sql,
			nowMs,
			batchSize: MAX_OUTBOX_FLUSH_BATCH,
			selectDue: (ts, limit) =>
				sqlAll(
					sql,
					"SELECT seq, kind, payload_json, queued_at, attempts, next_attempt_at, CASE kind WHEN 'run_summary' THEN json_extract(payload_json, '$.turn') END AS run_turn FROM tenant_outbox WHERE next_attempt_at <= ? ORDER BY seq ASC LIMIT ?",
					ts,
					limit,
				).map((row) => {
					const kindRaw = rowString(row, "kind")
					return {
						seq: rowNumber(row, "seq"),
						kind: outboxKindOf(kindRaw),
						payloadJson: rowString(row, "payload_json"),
						queuedAt: rowNumber(row, "queued_at"),
						dueAt: rowNumber(row, "next_attempt_at"),
						attempts: rowNumber(row, "attempts"),
						...claimedRun(rowNullableNumber(row, "run_turn")),
					}
				}),
			claimRow: (item, claimUntilMs, claimId) => {
				sql.exec(
					"UPDATE tenant_outbox SET next_attempt_at = ?, claim_id = ? WHERE seq = ?",
					claimUntilMs,
					claimId,
					item.seq,
				)
			},
			deliver,
			deleteRow: (item, claimId) =>
				sqlOne(
					sql,
					"DELETE FROM tenant_outbox WHERE seq = ? AND claim_id = ? RETURNING 1",
					item.seq,
					claimId,
				) !== undefined,
			recordFailure: (item, failure, claimId) =>
				sqlOne(
					sql,
					"UPDATE tenant_outbox SET attempts = ?, next_attempt_at = ?, last_error = ?, claim_id = NULL WHERE seq = ? AND claim_id = ? RETURNING 1",
					failure.attempts,
					failure.nextAttemptAt,
					failure.lastError,
					item.seq,
					claimId,
				) !== undefined,
			countRemaining: () => {
				const remRow = sqlOne(sql, "SELECT COUNT(*) AS count FROM tenant_outbox")
				return remRow === undefined ? 0 : rowNumber(remRow, "count")
			},
			...(options?.observe === undefined ? {} : { observe: options.observe }),
			...(options?.onStuck === undefined ? {} : { onStuck: options.onStuck }),
		})

	const subagentSpend = makeSubagentSpendStore(sql, now)
	const { claimIdempotencyInTx, settleModelRequestInTx, ...runtimeStore } = makeSessionRuntimeStore(
		sql,
		now,
		{ initialIdempotencyPruneAt: migrationReport.previousVersion === 0 ? initTs : null },
	)

	// The session that started this one as a subagent. A fork names its parent too, but not in its metadata.
	const subagentParent = (): string | null => {
		const row = sqlOne(
			sql,
			"SELECT parent_session_id FROM session_meta WHERE id = 1 AND parent_session_id = (SELECT json_extract(metadata_json, '$.parent_session_id') FROM session_details WHERE id = 1 AND json_valid(metadata_json))",
		)
		return row === undefined ? null : rowNullableString(row, "parent_session_id")
	}

	const queueUsageSettlementInTx = (
		request: SessionModelRequestRecord,
		costMicroUsd: number | null,
		settledAt: number,
		dueAt: number,
		subagentOf: string | null,
	): void => {
		sql.exec(
			`INSERT INTO tenant_outbox (kind, payload_json, queued_at, attempts, next_attempt_at, last_error) SELECT 'usage_settlement', json_object('actor', (${TURN_USAGE_ACTOR_SQL}), 'requestId', ?, 'workspaceId', tenant_id, 'sessionId', session_id, 'agentId', agent_id, 'model', ?, 'inputTokens', ?, 'outputTokens', ?, 'totalTokens', ?, 'costMicroUsd', ?, 'settledAt', ?, 'subagentOf', ?), ?, 0, ?, NULL FROM session_meta WHERE id = 1`,
			isContextChangeRequest(request.request_id) ? null : request.turn,
			request.request_id,
			usageModelId(request.provider, request.model),
			request.input_tokens,
			request.output_tokens,
			request.total_tokens,
			costMicroUsd,
			settledAt,
			subagentOf,
			settledAt,
			dueAt,
		)
	}

	/**
	 * Keeps what a deletion's erase would take from the workspace's ledger. A call that has not settled may
	 * still report its cost: its debit waits for that, then goes out without a price.
	 */
	const keepUnsettledCostInTx = (nowMs: number): void => {
		const cut = sqlAll(
			sql,
			"SELECT request_id FROM session_model_requests WHERE status = 'started'",
		)
		for (const row of cut) {
			const request = runtimeStore.getModelRequest(rowString(row, "request_id"))
			if (request !== null) {
				queueUsageSettlementInTx(request, null, nowMs, nowMs + CUT_CALL_WAIT_MS, subagentParent())
			}
		}
		const queued = sqlAll(
			sql,
			"SELECT o.seq, r.request_id, r.turn, r.status = 'started' AS cut, NULLIF(r.reserved_micro_usd, 0) AS most FROM tenant_outbox o JOIN session_model_requests r ON r.request_id = json_extract(o.payload_json, '$.requestId') WHERE o.kind = 'usage_settlement'",
		)
		for (const row of queued) {
			const requestId = rowString(row, "request_id")
			const held = getRunBudgetReport(requestId, rowNumber(row, "turn"))
			if (held !== null) {
				sql.exec(
					"UPDATE tenant_outbox SET payload_json = json_set(payload_json, '$.runBudget', json(?)) WHERE seq = ?",
					JSON.stringify({
						...held,
						...(rowNumber(row, "cut") === 0
							? {}
							: { cut_micro_usd: rowNullableNumber(row, "most") }),
					}),
					rowNumber(row, "seq"),
				)
			}
		}
	}

	/** Settles a call its session's deletion cut. False when nothing here waits for its cost. */
	const settleCutCall = (
		input: Pick<
			Parameters<typeof settleModelRequestInTx>[0],
			| "request_id"
			| "status"
			| "input_tokens"
			| "output_tokens"
			| "total_tokens"
			| "cost_micro_usd"
			| "priced"
		>,
		nowMs: number,
	): boolean =>
		sql.transaction(() => {
			const row = sqlOne(
				sql,
				"SELECT seq, claim_id, json_extract(payload_json, '$.costMicroUsd') AS cost, json_extract(payload_json, '$.runBudget.report.payer_id') AS payer FROM tenant_outbox WHERE kind = 'usage_settlement' AND json_extract(payload_json, '$.requestId') = ?",
				input.request_id,
			)
			if (row === undefined) {
				return false
			}
			if (rowNullableNumber(row, "cost") !== null || rowNullableString(row, "claim_id") !== null) {
				return true
			}
			const seq = rowNumber(row, "seq")
			if (input.status === "failed") {
				sql.exec("DELETE FROM tenant_outbox WHERE seq = ?", seq)
				return true
			}
			sql.exec(
				"UPDATE tenant_outbox SET payload_json = json_set(payload_json, '$.inputTokens', ?, '$.outputTokens', ?, '$.totalTokens', ?, '$.costMicroUsd', ?, '$.settledAt', ?), next_attempt_at = ? WHERE seq = ?",
				input.input_tokens,
				input.output_tokens,
				input.total_tokens,
				input.priced ? input.cost_micro_usd : null,
				nowMs,
				nowMs,
				seq,
			)
			const payer = rowNullableString(row, "payer")
			if (input.priced && payer !== null) {
				// Every total of this turn holds the call.
				sql.exec(
					"UPDATE tenant_outbox SET payload_json = json_set(payload_json, '$.runBudget.report.spent_micro_usd', json_extract(payload_json, '$.runBudget.report.spent_micro_usd') + ?) WHERE kind = 'usage_settlement' AND json_extract(payload_json, '$.runBudget.report.payer_id') = ?",
					input.cost_micro_usd,
					payer,
				)
			}
			return true
		})

	/** Settles a request once: its record, its cost in the session's spend and its debit commit together. */
	const settleModelRequest = (
		input: Parameters<typeof settleModelRequestInTx>[0] & { readonly run_budget?: boolean },
	): SettledModelRequest | null =>
		sql.transaction(() => {
			const settled = settleModelRequestInTx(input)
			if (settled === null) {
				return null
			}
			const settledAt = settled.settled_at ?? now()
			const stored = readStateInTx()
			const subagentOf = stored.parentSessionId === null ? null : subagentParent()
			if (settled.status === "settled") {
				queueUsageSettlementInTx(
					settled,
					settled.priced ? settled.cost_micro_usd : null,
					settledAt,
					settledAt,
					subagentOf,
				)
			}
			const transition = applyActionInTx(
				{ type: "model_settled", costMicroUsd: input.priced ? input.cost_micro_usd : null },
				settledAt,
				stored,
			)
			const { state } = transition
			const turnOpen =
				settled.turn === state.turn && (state.status === "running" || state.status === "paused")
			if (settled.turn <= state.turn && !turnOpen && !isContextChangeRequest(settled.request_id)) {
				const run = getRun(settled.turn)
				if (run?.status === "settled") {
					enqueueRunSummary(run, undefined, true)
				}
			}
			return {
				settledAt,
				transition,
				subagentOf,
				...(input.run_budget === true
					? { runBudget: getRunBudgetReport(settled.request_id, settled.turn) }
					: {}),
			}
		})

	const getSnapshot = (): SessionSnapshot | null => {
		const row = sqlOne(sql, SNAPSHOT_SELECT_SQL)
		if (row === undefined) {
			return null
		}
		const meta = decodeMeta(row)
		sessionIds = { sessionId: meta.sessionId, tenantId: meta.tenantId }
		return {
			meta,
			...(rowNumber(row, "unpriced_acks") === 0
				? {}
				: { unpricedAcks: rowNumber(row, "unpriced_acks") }),
			state: decodeSessionCoreState(rowString(row, "state_json")),
			details:
				rowNullableNumber(row, "details_present") === null
					? DEFAULT_SESSION_DETAILS
					: decodeSessionDetails(row),
		}
	}

	/**
	 * Moves the Session to another model unless it has ended, runs a turn or waits on an answer.
	 * The check and the write are one step, so no turn starts between them.
	 */
	const selectRuntime = (next: Pick<SessionRuntime, "harness" | "model">): RuntimeSelection => {
		const snapshot = getSnapshot()
		if (
			snapshot === null ||
			snapshot.details.deleted ||
			snapshot.details.archived ||
			snapshot.state.status === "terminated"
		) {
			return "terminated"
		}
		const { state, details } = snapshot
		if (state.status === "running") {
			return "running"
		}
		if (state.status === "paused" || state.pendingActionCallIds.length > 0) {
			return "requires_action"
		}
		const current = decodeSessionRuntimeJson(details.runtime_json)
		if (current?.model.id !== next.model.id) {
			const runtime: SessionRuntime = {
				harness: next.harness,
				model: next.model,
				generation: (current?.generation ?? 0) + 1,
			}
			runtimeStore.patchDetails({ runtime_json: JSON.stringify(runtime) })
		}
		return "selected"
	}

	const commitToolAnswer = async (input: {
		readonly turn: number
		readonly decision: Parameters<typeof runtimeStore.resolveToolConfirmation>[0]
		readonly event?: EventInput
		readonly receiptKey?: string
	}) => {
		const prepared = input.event === undefined ? undefined : await prepareEvent(input.event, true)
		try {
			return sql.transaction(() => {
				const snapshot = getSnapshot()
				if (snapshot === null) {
					return null
				}
				const { meta, state, details } = snapshot
				const { turn, decision } = input
				const call = runtimeStore.getToolConfirmation(decision.id)
				if (
					details.deleted ||
					details.archived ||
					details.interrupted ||
					(state.status !== "running" && state.status !== "paused") ||
					state.turn !== turn ||
					call === null ||
					call.status !== "pending" ||
					call.turn !== turn ||
					(decision.status !== "expired" && call.expires_at !== null && call.expires_at <= now())
				) {
					return null
				}
				runtimeStore.resolveToolConfirmation(decision)
				const event = prepared?.append()
				const next = applyActionInTx({ type: "resume_action", callId: call.tool_use_id }).state
				const resumed = state.status === "paused" && next.status === "running"
				let status: SessionEventRow | undefined
				const segment = details.model_requests_started + 1
				if (state.status === "paused") {
					const runtime = decodeSessionRuntimeJson(details.runtime_json)
					const payload = resumed
						? {
								type: "session.status_running",
								turn,
								...(runtime === undefined ? {} : { runtime }),
							}
						: {
								type: "session.status_idle",
								turn,
								stop_reason: { type: "requires_action" },
								event_ids: next.pendingActionCallIds,
								usage: decodeSessionExtendedContext(details.system_context_json).turn_usage,
							}
					const eventId = submittedSessionEventId(
						meta.sessionId,
						resumed ? `running:${turn}:${segment}` : `pause-refresh:${turn}:${call.tool_use_id}`,
					)
					const json = JSON.stringify(payload)
					status = insertEvent(
						{ eventId, turn, type: payload.type, payload },
						json,
						textEncoder.encode(json).byteLength,
						null,
					)
				}
				if (input.receiptKey !== undefined && event !== undefined) {
					claimIdempotencyInTx({
						key_hash: input.receiptKey,
						fingerprint: event.eventId,
						result_json: JSON.stringify({ event, resumed }),
					})
				}
				return { event, status, fork: resumed ? { turn, segment } : null }
			})
		} finally {
			// A lost transaction reply can still mean the staged object is referenced.
			const key = prepared?.stagedKey
			if (
				key !== null &&
				key !== undefined &&
				input.event !== undefined &&
				sqlOne(
					sql,
					"SELECT 1 FROM events WHERE event_id = ? AND spillover_r2_key = ?",
					input.event.eventId,
					key,
				) === undefined
			) {
				await bestEffortDeleteSpillover(options?.spillover, [key])
			}
		}
	}

	const cancelPendingCalls = (turn: number): ReadonlyArray<string> =>
		runtimeStore.listPendingToolConfirmations(turn).map((call) => {
			runtimeStore.resolveToolConfirmation({ id: call.id, status: "cancelled" })
			return call.tool_use_id
		})

	/** Writes the events and details of a segment that is over. The caller has changed the state in this transaction. */
	const closeSegmentInTx = (
		{ meta, details }: SessionSnapshot,
		{ turn, segment, openRequestId }: TurnFailureFence,
		closing: {
			readonly usage: ModelUsage
			readonly isError: boolean
			readonly error?: { readonly type: string; readonly message: string; readonly retry: string }
			readonly status?:
				| { readonly type: "terminated"; readonly payload: object }
				| { readonly type: "paused"; readonly payload: object }
				| {
						readonly type: "idle"
						readonly payload: object
						readonly run?: Pick<EventInput, "runOutput" | "runVerification" | "runTiming">
				  }
			readonly context?: (context: SessionExtendedContext) => SessionExtendedContext
		},
		atMs: number,
	) => {
		const events: Array<SessionEventRow> = []
		const append = <Payload extends { readonly type: string }>(
			prefix: string,
			payload: Payload,
			run?: Pick<EventInput, "runOutput" | "runVerification" | "runTiming">,
		) => {
			const eventId = submittedSessionEventId(meta.sessionId, `${prefix}:${turn}:${segment}`)
			const json = JSON.stringify(payload)
			const row = insertEvent(
				{ eventId, turn, type: payload.type, payload, ...run },
				json,
				textEncoder.encode(json).byteLength,
				null,
			)
			events.push(row)
			return row
		}
		if (openRequestId !== null) {
			append("req-end", {
				type: "span.model_request_end",
				turn,
				request_seq: segment,
				model_request_start_id: openRequestId,
				model_usage: closing.usage,
				is_error: closing.isError,
			})
		}
		if (closing.error !== undefined) {
			const { type, message, retry } = closing.error
			append("err", {
				type: "session.error",
				turn,
				error: { type, message, retry_status: { type: retry } },
			})
		}
		const before = decodeSessionExtendedContext(details.system_context_json)
		const context = {
			...before,
			usage: addModelUsage(before.usage, closing.usage),
			turn_usage: addModelUsage(before.turn_usage, closing.usage),
			preview: {
				...EMPTY_PREVIEW_STATE,
				stopped_request_id: openRequestId ?? before.preview.stopped_request_id,
			},
		}
		const { status } = closing
		const settled =
			status === undefined
				? undefined
				: status.type === "terminated"
					? append("term", {
							type: "session.status_terminated",
							turn,
							...status.payload,
						})
					: append(
							status.type === "paused" ? "pause" : "idle",
							{
								type: "session.status_idle",
								turn,
								...status.payload,
								usage: context.turn_usage,
							},
							status.type === "idle" ? status.run : undefined,
						)
		const ended = status !== undefined && status.type !== "paused"
		runtimeStore.patchDetails({
			open_model_request_id: null,
			...(ended ? { interrupted: false } : {}),
			system_context_json: JSON.stringify({
				...(closing.context?.(context) ?? context),
				...(settled?.type === "session.status_idle"
					? { last_turn_context: decodeIdleContext(settled.payloadJson).context }
					: {}),
				...(ended && settled !== undefined
					? {
							turn_completed_at: {
								...before.turn_completed_at,
								[String(turn)]: before.turn_completed_at?.[String(turn)] ?? settled.createdAt,
							},
						}
					: {}),
			}),
		})
		if (settled === undefined || status?.type === "terminated") {
			return { events, webhook: null }
		}
		const webhook = {
			sessionId: meta.sessionId,
			workspaceId: meta.tenantId,
			seq: settled.seq,
			occurred_at: settled.createdAt,
			turn,
		}
		return {
			events,
			webhook: { ...webhook, outboxSeq: enqueueOutbox("idle_webhook", webhook, atMs) },
		}
	}

	/**
	 * Ends or pauses the running turn in one write, or closes the segment when every answer it waits for is in.
	 * The state decides what the ending becomes: a spend stop outranks an interrupt, and both outrank the harness.
	 */
	const endTurnSegment = (
		input: EndTurnSegmentInput,
		atMs: number = now(),
	): EndTurnSegmentResult | null =>
		sql.transaction(() => {
			const snapshot = getSnapshot()
			if (snapshot === null) {
				return null
			}
			const { state, details, meta } = snapshot
			const { turn, openRequestId, ending, usage } = input
			if (details.archived || details.deleted || state.turn !== turn) {
				return null
			}
			if (
				state.status !== (ending.type === "dismissed" ? "paused" : "running") ||
				// The id names the turn and the segment.
				details.open_model_request_id !== openRequestId
			) {
				return null
			}
			const stopped = isStoppedBySpend(state)
			const interrupted = !stopped && (ending.type === "dismissed" || details.interrupted)
			const apply = (action: SessionAction) =>
				applyActionInTx(action, atMs, {
					state,
					sessionId: meta.sessionId,
					tenantId: meta.tenantId,
					parentSessionId: meta.parentSessionId,
				})

			if (ending.type === "parked" && !stopped && !interrupted) {
				const callIds = runtimeStore.listPendingToolConfirmations(turn).map((c) => c.tool_use_id)
				const parked =
					callIds.length === 0 ? state : apply({ type: "pause_for_action", callIds }).state
				const closed = closeSegmentInTx(
					snapshot,
					input,
					{
						usage,
						isError: false,
						...(callIds.length === 0
							? {}
							: {
									status: {
										type: "paused",
										payload: { stop_reason: { type: "requires_action" }, event_ids: callIds },
									},
								}),
					},
					atMs,
				)
				return { type: callIds.length === 0 ? "continues" : "paused", state: parked, ...closed }
			}

			const admission = checkSpendAdmission(state.spend)
			const refusal = state.spend.turnSpendStop ?? null
			// Every refusal by a limit is recorded in the turn; a billing error without one is the provider's own.
			const refusedBy =
				ending.type === "refused"
					? (refusal ?? (admission.ok ? null : admission.stopReason))
					: ending.type === "failed" && ending.error.type === "billing_error"
						? refusal
						: null
			const spendStop = stopped ? ("budget_reached" as const) : refusedBy
			if (ending.type === "refused" && spendStop === null) {
				return null
			}
			const terminal = ending.type === "failed" && ending.terminal
			const limit =
				state.spend.turnSpendLimit ?? (stopped || admission.ok ? undefined : ("session" as const))
			const budgetStop: BudgetStop | null | undefined =
				limit === "unread"
					? null
					: limit === undefined || limit === "workspace"
						? input.budgetStop
						: {
								reason: spendStop === "budget_reached" ? "limit_reached" : "unpriced_request",
								budget: null,
								limit,
							}
			if (
				spendStop !== null &&
				!terminal &&
				ending.type !== "refused" &&
				budgetStop === undefined
			) {
				return {
					type: "needs_budget_stop",
					agentId: meta.agentId,
					reason: spendStop,
					...(limit === "workspace" ? { limit } : {}),
				}
			}
			const replied = ending.type === "replied" ? ending : undefined
			const failed =
				ending.type === "failed" &&
				spendStop === null &&
				!(interrupted && ending.error.type === HARNESS_UNAVAILABLE)
					? ending
					: undefined
			const stopReason: StopReason = {
				type:
					spendStop ??
					(failed !== undefined
						? "retries_exhausted"
						: replied === undefined || interrupted
							? "interrupted"
							: replied.stopReason),
			}
			const cancelledIds = replied === undefined ? cancelPendingCalls(turn) : []
			const { state: next, requeued } = apply(
				terminal
					? { type: "archive" }
					: {
							type: "complete_turn",
							stopReason:
								spendStop ??
								(failed !== undefined
									? "error"
									: replied === undefined || interrupted
										? "interrupted"
										: replied.stopReason === "refusal"
											? "refusal"
											: "end_turn"),
							...(replied?.lateInputs === undefined ? {} : { lateInputs: replied.lateInputs }),
						},
			)
			const cancelled = cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }
			const closed = closeSegmentInTx(
				snapshot,
				input,
				{
					usage,
					isError: replied === undefined && spendStop === null,
					...(failed === undefined
						? {}
						: { error: { ...failed.error, retry: terminal ? "terminal" : "exhausted" } }),
					status: terminal
						? { type: "terminated", payload: cancelled }
						: {
								type: "idle",
								payload: {
									stop_reason: stopReason,
									...(interrupted && stopReason.type === "interrupted"
										? { interrupted_by_user: true }
										: {}),
									...(spendStop === null || budgetStop === undefined || budgetStop === null
										? {}
										: { budget_stop: budgetStop }),
									...(replied?.output === undefined
										? {}
										: { output_grade: outputGrade(replied.output) }),
									...cancelled,
								},
								...(replied === undefined
									? {}
									: {
											run: {
												...(replied.output === undefined ? {} : { runOutput: replied.output }),
												...(replied.verification === undefined
													? {}
													: { runVerification: replied.verification }),
												...(replied.timing === undefined ? {} : { runTiming: replied.timing }),
											},
										}),
							},
					...(replied === undefined
						? {}
						: { context: (context) => contextAfterReply(context, turn, replied) }),
				},
				atMs,
			)
			return {
				type: "ended",
				stopReason,
				state: next,
				...closed,
				events: [...requeued, ...closed.events],
			}
		})

	/** Archives the session and ends its turn in one write; null when it is archived or gone. */
	const archive = (atMs: number = now()): SessionArchiving | null =>
		sql.transaction(() => {
			const snapshot = getSnapshot()
			if (snapshot === null) {
				return null
			}
			const { meta, state, details } = snapshot
			// v0.0.9 marked a session archived before it ended the turn, so that alone is not an archive.
			if (details.deleted || (details.archived && state.status === "terminated")) {
				return null
			}
			const archivedAt = details.archived_at ?? atMs
			const { turn } = state
			const wasActive = state.status === "running" || state.status === "paused"
			const append = <Payload extends { readonly type: string }>(key: string, payload: Payload) => {
				const json = JSON.stringify(payload)
				return insertEvent(
					{
						eventId: submittedSessionEventId(meta.sessionId, `${key}:${archivedAt}`),
						turn,
						type: payload.type,
						payload,
					},
					json,
					textEncoder.encode(json).byteLength,
					null,
				)
			}
			const cancelledIds = wasActive ? cancelPendingCalls(turn) : []
			const requestEnd =
				wasActive && details.open_model_request_id !== null
					? append(`req-end-archive:${turn}`, {
							type: "span.model_request_end",
							turn,
							request_seq: Math.max(1, details.model_requests_started),
							model_request_start_id: details.open_model_request_id,
							model_usage: EMPTY_MODEL_USAGE,
							is_error: true,
						})
					: undefined
			applyActionInTx({ type: "archive" }, atMs)
			const terminated = append("terminated", {
				type: "session.status_terminated",
				turn,
				...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
			})
			const context = decodeSessionExtendedContext(details.system_context_json)
			runtimeStore.patchDetails({
				archived: true,
				archived_at: archivedAt,
				open_model_request_id: null,
				...(wasActive
					? {
							system_context_json: JSON.stringify({
								...context,
								preview: EMPTY_PREVIEW_STATE,
								turn_completed_at: {
									...context.turn_completed_at,
									[String(turn)]: context.turn_completed_at?.[String(turn)] ?? terminated.createdAt,
								},
							}),
						}
					: {}),
			})
			const archived = append("archived", { type: "session.archived" })
			return {
				turn,
				terminated,
				events: [...(requestEnd === undefined ? [] : [requestEnd]), terminated, archived],
			}
		})

	const failRunningTurn = (
		fence: TurnFailureFence,
		cause: "recovery_strike" | "abandon_interrupted_turn",
		atMs: number = now(),
	) =>
		sql.transaction(() => {
			const snapshot = getSnapshot()
			if (snapshot === null) {
				return null
			}
			const { state, details, meta } = snapshot
			const { turn, openRequestId } = fence
			if (
				details.archived ||
				details.deleted ||
				state.status !== "running" ||
				state.turn !== turn ||
				details.model_requests_started !== fence.segment ||
				details.open_model_request_id !== openRequestId
			) {
				return null
			}
			const stopped = isStoppedBySpend(state)
			if (cause === "abandon_interrupted_turn" && !details.interrupted && !stopped) {
				return null
			}
			const { failedByRecoveryExhaustion, requeued } = applyActionInTx(
				cause === "recovery_strike"
					? { type: "recovery_strike", atMs }
					: { type: "complete_turn", stopReason: stopped ? "budget_reached" : "interrupted" },
				atMs,
			)
			if (cause === "recovery_strike" && !failedByRecoveryExhaustion) {
				return null
			}
			const cancelledIds = cancelPendingCalls(turn)
			const failed = cause === "recovery_strike" && !stopped
			const interrupted = !failed && !stopped
			const closed = closeSegmentInTx(
				snapshot,
				{ turn, segment: Math.max(1, fence.segment), openRequestId },
				{
					usage: EMPTY_MODEL_USAGE,
					isError: !stopped,
					...(failed
						? {
								error: {
									type: "recovery_exhausted",
									message: "The run was sealed after 3 crash recovery strikes within 15 minutes.",
									retry: "exhausted",
								},
							}
						: {}),
					status: {
						type: "idle",
						payload: {
							stop_reason: {
								type: stopped ? "budget_reached" : failed ? "retries_exhausted" : "interrupted",
							},
							...(interrupted ? { interrupted_by_user: true } : {}),
							...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
						},
					},
				},
				atMs,
			)
			return { sessionId: meta.sessionId, events: [...requeued, ...closed.events] }
		})

	/** The message as the session took it before, in its log for good; null for one it does not have. */
	const findInput = (inputId: string): TakenInput | null => {
		const row = sqlOne(
			sql,
			"SELECT seq, event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at FROM events WHERE event_id = ?",
			inputId,
		)
		if (row === undefined) {
			return null
		}
		const snapshot = getSnapshot()
		if (snapshot === null) {
			return null
		}
		const event = decodeEventRow(row)
		const { state, details } = snapshot
		if (sqlOne(sql, "SELECT seq FROM pending_inputs WHERE input_id = ?", inputId) !== undefined) {
			return { event, status: "waiting" }
		}
		const hadTurn = event.turn > 0 && event.turn <= state.turn
		const ended = details.archived || state.status === "terminated"
		return { event, status: ended && !hadTurn ? "dropped" : "taken" }
	}

	/** What a message taken before answers. Asked ahead of every refusal: a refused repeat would be sent as a new message. */
	const takenInput = (inputId: string, state: SessionCoreState) => {
		const taken = findInput(inputId)
		if (taken === null) {
			return null
		}
		const { event, status } = taken
		if (status === "dropped") {
			return { status: "archived" as const }
		}
		return status === "waiting"
			? {
					status: "queued" as const,
					turn: event.turn,
					queueDepth: countPendingInputs(),
					state,
					event,
				}
			: {
					status: "duplicate" as const,
					turn: event.turn,
					started: event.turn <= state.turn,
					state,
					event,
				}
	}

	const submitUserInput = async (
		input: SubmitUserInputRequest,
		atMs?: number,
	): Promise<SubmitUserInputResult> => {
		let preparedEvent:
			| {
					readonly payloadJson: string
					readonly spilloverR2Key: string | null
					readonly bytes: number
			  }
			| undefined
		const stagedKeys: Array<string> = []
		if (input.eventPayload !== undefined) {
			const rawJson = JSON.stringify(input.eventPayload)
			const rawBytes = textEncoder.encode(rawJson)
			let payloadJson = rawJson
			let spilloverR2Key: string | null = null
			if (rawBytes.byteLength > MAX_INLINE_TOOL_RESULT_BYTES && options?.spillover !== undefined) {
				const preSnapshot = getSnapshot()
				if (preSnapshot === null) {
					return { status: "not_found" }
				}
				const { meta: preMeta, state: preState, details: preDetails } = preSnapshot
				if (input.expectedTenantId !== undefined && preMeta.tenantId !== input.expectedTenantId) {
					return { status: "not_found" }
				}
				if (preDetails.deleted) {
					return { status: "not_found" }
				}
				const taken = takenInput(input.inputId, preState)
				if (taken !== null) {
					return taken
				}
				if (preDetails.archived || preState.status === "terminated") {
					return { status: "archived" }
				}
				if (preState.status === "paused") {
					return { status: "paused" }
				}
				const waiting = preState.status === "idle" ? 0 : countPendingInputs()
				if (waiting >= input.maxPending) {
					return { status: "queue_full", queue_length: waiting }
				}
				spilloverR2Key = `${sessionSpilloverPrefix(preMeta.tenantId, preMeta.sessionId)}${input.inputId}.json`
				await options.spillover.put(spilloverR2Key, rawBytes)
				stagedKeys.push(spilloverR2Key)
				const decodedMeta = decodeSpilloverMetaFields(input.eventPayload)
				const metaFields = decodedMeta._tag === "Some" ? decodedMeta.value : {}
				payloadJson = JSON.stringify({
					...metaFields,
					spilled: true,
					spillover_r2_key: spilloverR2Key,
					original_bytes: rawBytes.byteLength,
					preview: rawJson.slice(0, 2048),
				})
			}
			preparedEvent = {
				payloadJson,
				spilloverR2Key,
				bytes: rawBytes.byteLength,
			}
		}

		let result: SubmitUserInputResult
		try {
			const earlier: Array<Awaited<ReturnType<typeof prepareEvent>>> = []
			for (const { inputId, eventPayload } of input.earlier ?? []) {
				const prepared = await prepareEvent({
					eventId: inputId,
					turn: 0,
					type: "user.message",
					payload: eventPayload,
					...(input.automationId === undefined ? {} : { automationId: input.automationId }),
				})
				earlier.push(prepared)
				if (prepared.stagedKey !== null) {
					stagedKeys.push(prepared.stagedKey)
				}
			}
			result = sql.transaction(() => {
				const snapshot = getSnapshot()
				if (snapshot === null) {
					return { status: "not_found" as const }
				}
				const { meta, state: before, details } = snapshot
				if (input.expectedTenantId !== undefined && meta.tenantId !== input.expectedTenantId) {
					return { status: "not_found" as const }
				}
				if (details.deleted) {
					return { status: "not_found" as const }
				}
				const taken = takenInput(input.inputId, before)
				if (taken !== null) {
					return taken
				}
				if (details.archived || before.status === "terminated") {
					return { status: "archived" as const }
				}
				if (before.status === "paused") {
					return { status: "paused" as const }
				}

				const ts = atMs ?? now()
				const actor = actorOf(input.eventPayload)
				const insertUserMessageEvent = (turn: number): SessionEventRow | null => {
					if (preparedEvent === undefined) {
						return null
					}
					const inserted = sqlOne(
						sql,
						"INSERT INTO events (event_id, turn, type, payload_json, spillover_r2_key, bytes, commit_id, created_at, automation_id) VALUES (?, ?, 'user.message', ?, ?, ?, NULL, ?, ?) RETURNING seq",
						input.inputId,
						turn,
						preparedEvent.payloadJson,
						preparedEvent.spilloverR2Key,
						preparedEvent.bytes,
						ts,
						input.automationId ?? null,
					)
					if (inserted === undefined) {
						throw new Error(`Event ${input.inputId} missing after insert`)
					}
					return {
						seq: rowNumber(inserted, "seq"),
						eventId: input.inputId,
						turn,
						type: "user.message",
						payloadJson: preparedEvent.payloadJson,
						spilloverR2Key: preparedEvent.spilloverR2Key,
						bytes: preparedEvent.bytes,
						commitId: null,
						createdAt: ts,
					}
				}

				if (before.status === "idle" && input.awaitingAdmission !== true) {
					// One statement reads both, because every turn starts here. The row without a seq sorts first.
					const rows = sqlAll(
						sql,
						`SELECT NULL AS seq, NULL AS payload_json, ${LEFT_TURN_COLUMN} UNION ALL SELECT seq, payload_json, NULL FROM pending_inputs ORDER BY seq ASC`,
						before.turn,
					)
					const priorRows = rows.slice(1)
					const priorInputs = priorRows.map((row) =>
						decodeSessionPendingInputPayload(rowString(row, "payload_json")),
					)
					const turn =
						priorRows.length === 0
							? nextTurn(before.turn, rows[0])
							: turnForInput(actor, before.turn, snapshot.details.system_context_json, input)
					const joins = priorInputs.every((prior) => prior.turn === turn)
					const transition = joins
						? reduceSession(before, { type: "start_turn", runId: input.runId, turn })
						: null
					if (transition?.turnStarted === true) {
						const lastPrior = priorRows.at(-1)
						if (lastPrior !== undefined) {
							sql.exec("DELETE FROM pending_inputs WHERE seq <= ?", rowNumber(lastPrior, "seq"))
						}
						sql.exec(
							"UPDATE session_meta SET state_json = ?, updated_at = ? WHERE id = 1",
							JSON.stringify(transition.state),
							ts,
						)
						recordRunStarted(input.runId, transition.state.turn, ts)
						replaceStatusSyncOutbox(meta, transition.state, ts)
						const earlierEvents = earlier.map(({ append }) => append(transition.state.turn))
						const event = insertUserMessageEvent(transition.state.turn)
						storeRunSettings(input, transition.state.turn, transition.state.turn)
						return {
							status: "started" as const,
							turn: transition.state.turn,
							runId: input.runId,
							state: transition.state,
							details,
							priorInputs,
							earlierEvents,
							event,
						}
					}
				}

				if (earlier.length > 0) {
					throw new Error("Messages that share a turn can only start one")
				}

				if (
					input.steeredTurn !== undefined &&
					before.status === "running" &&
					before.turn === input.steeredTurn
				) {
					sql.exec(
						"INSERT INTO steered_inputs (input_id, payload_json, created_at) VALUES (?, ?, ?)",
						input.inputId,
						encodeSessionPendingInputPayload({
							event_id: input.inputId,
							text: input.text,
							images: input.images,
							turn: before.turn + 1,
						}),
						ts,
					)
					const steered = applyActionInTx({ type: "input_steered" }, ts)
					return {
						status: "steered" as const,
						turn: before.turn,
						state: steered.state,
						event: insertUserMessageEvent(before.turn),
					}
				}

				const currentDepth = countPendingInputs()
				// An idle session starts the turn that waits ahead of this message, which makes room for it.
				const startsWaiting = before.status === "idle" && input.awaitingAdmission !== true
				if (currentDepth >= input.maxPending && !startsWaiting) {
					return { status: "queue_full" as const, queue_length: currentDepth }
				}
				const targetTurn = turnForInput(
					actor,
					before.turn,
					snapshot.details.system_context_json,
					input,
				)
				// As for a message that comes due: what held the waiting messages back is over.
				const state = startsWaiting ? { ...before, lastStopReason: null } : before
				if (startsWaiting) {
					sql.exec("UPDATE session_meta SET state_json = ? WHERE id = 1", JSON.stringify(state))
				}
				const payloadJson = encodeSessionPendingInputPayload({
					event_id: input.inputId,
					text: input.text,
					images: input.images,
					turn: targetTurn,
				})
				sql.exec(
					"INSERT INTO pending_inputs (input_id, payload_json, created_at) VALUES (?, ?, ?)",
					input.inputId,
					payloadJson,
					ts,
				)
				const event = insertUserMessageEvent(targetTurn)
				storeRunSettings(input, targetTurn, before.turn)
				return {
					status: "queued" as const,
					turn: targetTurn,
					queueDepth: currentDepth + 1,
					...(startsWaiting ? { startsWaiting } : {}),
					state,
					event,
				}
			})
		} catch (error) {
			if (stagedKeys.length > 0) {
				await bestEffortDeleteSpillover(options?.spillover, stagedKeys)
			}
			throw error
		}
		if (
			stagedKeys.length > 0 &&
			(result.status === "not_found" ||
				result.status === "archived" ||
				result.status === "paused" ||
				result.status === "queue_full")
		) {
			await bestEffortDeleteSpillover(options?.spillover, stagedKeys)
		}
		return result
	}

	const drainPendingInputs = (
		input: { readonly runId: string },
		atMs?: number,
	): DrainPendingInputsResult =>
		sql.transaction(() => {
			const rows = sqlAll(
				sql,
				"SELECT seq, input_id, payload_json, created_at FROM pending_inputs ORDER BY seq ASC",
			)
			if (rows.length === 0) {
				return { claimed: false as const, inputs: [] }
			}
			const snapshot = getSnapshot()
			if (snapshot === null) {
				return { claimed: false as const, inputs: [] }
			}
			const { meta, state: before, details } = snapshot
			if (details.deleted || details.archived || before.status !== "idle") {
				return { claimed: false as const, inputs: [] }
			}
			const waiting = rows.map((row) =>
				decodeSessionPendingInputPayload(rowString(row, "payload_json")),
			)
			// The lowest turn, and only its rows: v0.0.9 may have queued one for it behind a later turn.
			const turn = Math.min(...waiting.map((next) => next.turn))
			const inputs = waiting.filter((next) => next.turn === turn)
			const transition = reduceSession(before, { type: "start_turn", runId: input.runId, turn })
			if (!transition.turnStarted) {
				return { claimed: false as const, inputs: [] }
			}
			const ts = atMs ?? now()
			sql.exec("DELETE FROM pending_inputs WHERE json_extract(payload_json, '$.turn') = ?", turn)
			sql.exec(
				"UPDATE session_meta SET state_json = ?, updated_at = ? WHERE id = 1",
				JSON.stringify(transition.state),
				ts,
			)
			recordRunStarted(input.runId, transition.state.turn, ts)
			replaceStatusSyncOutbox(meta, transition.state, ts)
			return {
				claimed: true as const,
				turn: transition.state.turn,
				runId: input.runId,
				inputs,
				state: transition.state,
				details,
			}
		})

	const getDeletionMarker = (): SessionDeletionMarker | null => {
		const row = sqlOne(sql, "SELECT payload_json FROM session_deletion WHERE id = 1")
		return row === undefined ? null : decodeSessionDeletionMarker(rowString(row, "payload_json"))
	}

	const recordDeletionMarkerInTx = (marker: SessionDeletionMarker): SessionDeletionMarker => {
		const existing = getDeletionMarker()
		if (existing !== null) {
			return existing
		}
		sql.exec(
			"INSERT INTO session_deletion (id, payload_json, requested_at) VALUES (1, ?, ?)",
			encodeSessionDeletionMarker(marker),
			Math.floor(marker.requested_at),
		)
		return marker
	}

	const recordDeletionMarker = (marker: SessionDeletionMarker): SessionDeletionMarker =>
		sql.transaction(() => recordDeletionMarkerInTx(marker))

	const checkpointDeletion = (
		marker: SessionDeletionMarker,
		progress: NonNullable<SessionDeletionMarker["progress"]>,
	) => {
		sql.exec(
			"UPDATE session_deletion SET payload_json = ? WHERE id = 1",
			encodeSessionDeletionMarker({ ...marker, progress }),
		)
		return progress
	}

	const clearDeletionMarker = (): void => {
		sql.exec("DELETE FROM session_deletion")
	}

	const eraseSessionDataInTx = (): void => {
		runtimeStore.eraseRuntimeTables()
		sql.exec("DELETE FROM events")
		clearHistoryIndex(sql)
		sql.exec("DELETE FROM runs")
		sql.exec("DELETE FROM run_records")
		sql.exec("DELETE FROM steps")
		sql.exec("DELETE FROM pending_inputs")
		sql.exec("DELETE FROM scheduled_inputs")
		sql.exec("DELETE FROM history_imports")
		sql.exec("DELETE FROM steered_inputs")
		// Usage, machine time and run summaries stay until deletion delivers them to the workspace.
		sql.exec("DELETE FROM tenant_outbox WHERE kind = 'status_sync'")
		subagentSpend.erase()
		sql.exec("DELETE FROM session_meta")
		sessionIds = null
	}

	const eraseSessionData = (): void => {
		sql.transaction(() => {
			eraseSessionDataInTx()
		})
	}

	const latestTerminatedEvent = (): SessionTerminatedEvent | null => {
		const row = sqlOne(
			sql,
			"SELECT e.seq, e.created_at, e.turn, COALESCE(d.archived, 0) AS archived FROM events e LEFT JOIN session_details d ON d.id = 1 WHERE e.type = 'session.status_terminated' ORDER BY e.seq DESC LIMIT 1",
		)
		return row === undefined
			? null
			: {
					seq: rowNumber(row, "seq"),
					occurred_at: rowNumber(row, "created_at"),
					...(rowNumber(row, "archived") === 1 ? {} : { turn: rowNumber(row, "turn") }),
				}
	}

	const beginDeletion = (
		input?: {
			readonly workspaceId?: string
			readonly unstoppedTurn?: number
			readonly webhookPending?: boolean
			/** A published session's ID is never used again; an undone fork's may be, by its retry. */
			readonly retireId?: boolean
		},
		atMs?: number,
	): BeginDeletionResult =>
		sql.transaction(() => {
			if (input?.retireId === true) {
				sql.exec(
					"INSERT OR IGNORE INTO session_tombstone (id, deleted_at) VALUES (1, ?)",
					Math.floor(atMs ?? now()),
				)
			}
			const existing = getDeletionMarker()
			if (existing !== null) {
				if (input?.workspaceId !== undefined && existing.workspace_id !== input.workspaceId) {
					return { status: "not_found" as const }
				}
				eraseSessionDataInTx()
				return { status: "already_deleting" as const, marker: existing }
			}
			const current = readMetaAndState()
			if (current === null) {
				return { status: "not_found" as const }
			}
			if (input?.workspaceId !== undefined && current.meta.tenantId !== input.workspaceId) {
				return { status: "not_found" as const }
			}
			const requestedAt = Math.floor(atMs ?? now())
			const detailsRow = sqlOne(sql, "SELECT runtime_json FROM session_details WHERE id = 1")
			const running = current.state.status === "running" || current.state.status === "paused"
			const marker: SessionDeletionMarker = {
				session_id: current.meta.sessionId,
				workspace_id: current.meta.tenantId,
				created_at: Math.floor(current.meta.createdAt),
				lineage_id: current.meta.lineageId,
				ref_name: current.meta.refName,
				harness_home_ref: current.meta.harnessHomeRef,
				spillover_prefix: sessionSpilloverPrefix(current.meta.tenantId, current.meta.sessionId),
				dep_cache_key: sessionDepCacheArchiveKey(current.meta.tenantId, current.meta.sessionId),
				dep_cache_prefix: sessionDepCachePrefix(current.meta.tenantId, current.meta.sessionId),
				requested_at: requestedAt,
				runtime_json:
					detailsRow === undefined ? null : rowNullableString(detailsRow, "runtime_json"),
				stop_turn: running ? current.state.turn : (input?.unstoppedTurn ?? null),
				terminated_webhook: input?.webhookPending === true ? latestTerminatedEvent() : null,
			}
			recordDeletionMarkerInTx(marker)
			keepUnsettledCostInTx(requestedAt)
			eraseSessionDataInTx()
			return { status: "started" as const, marker }
		})

	const runSpendLimitInTx = (turn: number): number | undefined => {
		const row = sqlOne(sql, "SELECT system_context_json FROM session_details WHERE id = 1")
		return row === undefined
			? undefined
			: decodeSessionExtendedContext(rowString(row, "system_context_json")).run_spend_limits?.[
					String(turn)
				]
	}

	/** Every request the session's limits hold is checked here, its own and its subagents'. */
	const checkLimitsInTx = (request: {
		readonly spend: SessionCoreState["spend"]
		readonly stale: boolean
		readonly turn: number
		readonly runLimit: number | undefined
		readonly max_cost_micro_usd?: number
		/** The subagents were asked for what they had not reported. */
		readonly checked?: boolean
	}):
		| Extract<SpendAdmissionDecision, { readonly ok: true }>
		| (Extract<SpendAdmissionDecision, { readonly ok: false }> & { readonly limit: SpendStopLimit })
		| { readonly check: SubagentSpendCheck } => {
		const { spend, stale, turn, runLimit } = request
		const named = (decision: SpendAdmissionDecision, counted: SessionCoreState["spend"]) =>
			decision.ok
				? decision
				: {
						...decision,
						limit: !checkSpendAdmission({ ...counted, tenantBudgetBlocked: false }).ok
							? ("session" as const)
							: stale || counted.tenantBudgetBlocked
								? ("workspace" as const)
								: ("run" as const),
					}
		if (spend.limitMicroUsd === undefined && runLimit === undefined) {
			return named(checkSpendAdmission(spend, stale), spend)
		}
		const unread =
			spend.limitMicroUsd === undefined || request.checked === true ? [] : subagentSpend.unread()
		if (unread.length > 0) {
			return { check: { unread, held: subagentSpend.unsettled(turn) } }
		}
		const subagents = subagentSpend.spent(turn)
		const total = {
			...spend,
			settledMicroUsd: spend.settledMicroUsd + subagents.settledMicroUsd,
			unpricedRequests: spend.unpricedRequests + subagents.unpricedRequests,
		}
		if (runLimit === undefined) {
			return named(checkSpendAdmission(total, stale), total)
		}
		const decision = checkRunSpendAdmission(
			total,
			stale,
			runLimit,
			runtimeStore.turnModelSpend(turn) + subagents.runMicroUsd,
			request.max_cost_micro_usd,
		)
		const held = decision.ok || request.checked === true ? [] : subagentSpend.unsettled(turn)
		return held.length === 0 ? named(decision, total) : { check: { unread: [], held } }
	}

	/** Admits a subagent's request under this session's limits and holds its most, in one step. */
	const admitSubagentRequest = (input: {
		readonly session_id: string
		readonly request_id: string
		/** The subagent's turn was started by a message of this session, so a run's cap holds it. */
		readonly from_parent: boolean
		readonly max_cost_micro_usd?: number
		readonly checked: boolean
	}): ModelAdmission | { readonly check: SubagentSpendCheck } =>
		sql.transaction(() => {
			const assigned = subagentSpend.assignment(input.session_id)
			if (assigned === null) {
				return { allowed: false, reason: "budget_unavailable" }
			}
			const { turn } = assigned
			const runLimit = input.from_parent
				? (assigned.runLimit ?? runSpendLimitInTx(turn))
				: undefined
			const spend = { ...readStateInTx().state.spend, tenantBudgetBlocked: false }
			const allowed: ModelAdmission =
				runLimit === undefined && spend.limitMicroUsd === undefined
					? { allowed: true }
					: { allowed: true, capped: true }
			if (subagentSpend.isCounted(input.request_id)) {
				return allowed
			}
			const admission = checkLimitsInTx({ ...input, spend, stale: false, turn, runLimit })
			if ("check" in admission) {
				return admission
			}
			if (!admission.ok) {
				return { allowed: false, reason: admission.stopReason }
			}
			subagentSpend.hold(
				input.session_id,
				input.request_id,
				input.from_parent ? turn : null,
				input.max_cost_micro_usd,
			)
			return allowed
		})

	/** Which of the session's limits is spent, its subagents' spend counted. Null while both leave room. */
	const spentLimit = (turn: number): SpentLimit | null =>
		sql.transaction(() => {
			const { spend } = readStateInTx().state
			const subagents = subagentSpend.spent(turn)
			const own = checkSpendAdmission({
				...spend,
				tenantBudgetBlocked: false,
				settledMicroUsd: spend.settledMicroUsd + subagents.settledMicroUsd,
				unpricedRequests: spend.unpricedRequests + subagents.unpricedRequests,
			})
			if (!own.ok) {
				return { limit: "session", reason: own.stopReason }
			}
			const runLimit = runSpendLimitInTx(turn)
			return runLimit !== undefined &&
				runtimeStore.turnModelSpend(turn) + subagents.runMicroUsd >= runLimit
				? { limit: "run", reason: "budget_reached" }
				: null
		})

	const admitModelRequest = (
		input: {
			readonly request_id: string
			readonly turn: number
			readonly provider: string
			readonly model: string
			readonly pricing_json?: string
			readonly workspace_budget?: "open" | "guarded"
			readonly unpriced_acks?: number
			readonly max_cost_micro_usd?: number
			readonly checked?: boolean
		},
		atMs?: number,
	): ModelAdmission | { readonly check: SubagentSpendCheck } =>
		sql.transaction(() => {
			const stored = readStateInTx()
			const state = stored.state
			const contextChange = isContextChangeRequest(input.request_id)
			const turn = contextChange ? Math.max(1, state.turn) : input.turn
			const spend = {
				...state.spend,
				// What stopped a turn that is over does not hold here: the workspace's budgets were asked just now.
				tenantBudgetBlocked: state.spend.tenantBudgetBlocked && state.status === "running",
			}
			if (!acceptsModelRequest(state, input)) {
				return { allowed: false, reason: "turn_ended" }
			}
			const runLimit = contextChange ? undefined : runSpendLimitInTx(turn)
			const allowed: ModelAdmission =
				runLimit !== undefined ||
				spend.limitMicroUsd !== undefined ||
				input.workspace_budget === "guarded"
					? { allowed: true, capped: true }
					: { allowed: true }
			// A repeated begin for a request already started is admitted without counting it again.
			const existing = runtimeStore.getModelRequest(input.request_id)
			if (existing !== null) {
				return existing.status === "started" && (contextChange || existing.turn === turn)
					? allowed
					: { allowed: false, reason: "turn_ended" }
			}
			// A delivery is either still pending or has advanced the acknowledgment count since the Tenant read.
			const stale =
				input.workspace_budget === "guarded" &&
				sqlOne(
					sql,
					"SELECT 1 FROM session_meta WHERE id=1 AND (unpriced_acks != ? OR EXISTS (SELECT 1 FROM tenant_outbox WHERE kind='usage_settlement' AND json_type(payload_json,'$.costMicroUsd')='null'))",
					input.unpriced_acks ?? 0,
				) !== undefined
			const admission = checkLimitsInTx({ ...input, spend, stale, turn, runLimit })
			if ("check" in admission) {
				return admission
			}
			if (!admission.ok) {
				if (!contextChange) {
					applyActionInTx(
						{ type: "spend_refused", reason: admission.stopReason, limit: admission.limit },
						atMs,
						stored,
					)
				}
				return { allowed: false, reason: admission.stopReason }
			}
			applyActionInTx({ type: "model_started", contextChange }, atMs, stored)
			runtimeStore.beginModelRequest({
				...input,
				turn,
				reserved_micro_usd: input.max_cost_micro_usd ?? 0,
			})
			return allowed
		})

	/** Null once stored, or why the change is refused. */
	const changeMount = (change: SessionMountChange): string | null =>
		sql.transaction(() => {
			const changed = changeMounts(runtimeStore.getDetails(), change)
			if (Result.isFailure(changed)) {
				return changed.failure
			}
			runtimeStore.patchDetails(changed.success)
			return null
		})

	const eraseAll = (): void => {
		sql.transaction(() => {
			eraseSessionDataInTx()
			sql.exec("DELETE FROM tenant_outbox")
			sql.exec("DELETE FROM session_deletion")
			sql.exec("DELETE FROM alarm_jobs")
		})
	}

	/** Whether the session's ID is never used again. An undone fork's may be, by its retry. */
	const isRetired = () => sqlOne(sql, "SELECT id FROM session_tombstone WHERE id = 1") !== undefined

	const slot = (): SessionSlot => {
		if (isRetired() || getDeletionMarker() !== null) {
			return "deleted"
		}
		const snapshot = getSnapshot()
		return snapshot === null ? "free" : snapshot.details.archived ? "archived" : "live"
	}

	/** Stores a turn's outputs record and, in the same write, the webhook that announces it. */
	const putSessionOutputs = (input: Parameters<typeof runtimeStore.putSessionOutputs>[0]) =>
		sql.transaction(() => {
			const record = runtimeStore.putSessionOutputs(input)
			const ids = readSessionIds()
			const webhook = {
				sessionId: ids.sessionId,
				workspaceId: ids.tenantId,
				turn: record.turn,
				occurred_at: record.saved_at,
				saved_files: decodeSavedOutputs(record.saved_json).some(
					(file) => file.turn === record.turn,
				),
			}
			return {
				record,
				webhook: {
					...webhook,
					outboxSeq: enqueueOutbox("outputs_webhook", webhook, record.saved_at),
				},
			}
		})

	return {
		...runtimeStore,
		settleModelRequest,
		settleCutCall,
		changeMount,
		putSessionOutputs,
		commitToolAnswer,
		deleteOutboxRow,
		endTurnSegment,
		archive,
		failRunningTurn,
		migrationReport,
		initSession,
		forkAttempt,
		completeFork,
		slot,
		getMeta,
		getState,
		getUnreportedSpend,
		getTurnOpener,
		getRunBudgetReport,
		getSnapshot,
		selectRuntime,
		applyAction,
		admitModelRequest,
		admitSubagentRequest,
		recordSubagentSpend: subagentSpend.recordSubagentSpend,
		spentLimit,
		submitUserInput,
		listPendingInputs,
		cancelPendingInput,
		moveAgentVersion,
		patchSettings,
		agentVersionAt,
		steerPendingInput,
		recordSubagentSession,
		listSubagentSessions,
		listScheduledInputs,
		scheduleUserMessage,
		scheduledTime,
		releaseScheduledInput,
		waitingFromSchedule,
		countPendingInputs,
		importHistory,
		admissionExpiresAt,
		dropLateInputs,
		releaseHeldInputs,
		drainPendingInputs,
		heartbeatRun,
		touchActiveRunHeartbeat,
		getActiveRunHeartbeat,
		appendEvent,
		listEvents,
		archiveTurns,
		readEvents,
		exportFork: async (
			...args: Parameters<typeof exportForkSnapshot>
		): Promise<SessionForkSnapshot> => {
			const snapshot = exportForkSnapshot(...args)
			return { ...snapshot, events: await restoreArchived(snapshot.events) }
		},
		getLatestSeq,
		historyPassages: (input: Parameters<typeof historyPassages>[1]) =>
			getSnapshot()?.meta.tenantId === input.workspace ? historyPassages(sql, input) : null,
		searchHistory: (input: Parameters<typeof searchHistory>[1]) => {
			const state = getState()
			return searchHistory(sql, input, state.status === "running" ? state.turn : undefined)
		},
		readHistory: (input: Parameters<typeof readHistory>[1]) => readHistory(sql, input),
		getRun,
		getRunForEvent,
		findInput,
		getTurnActor,
		resultTakenBy,
		nextProcessWake,
		getFirstTurn,
		readTurnEvents,
		getRunCommits,
		listRuns,
		recordStep,
		exportForkSnapshot,
		importForkEvents,
		enqueueUsageSettlement,
		nextOutboxAttemptAt,
		countPendingOutbox,
		enqueueTrace: (workspace: string, sessionId: string, turn: number, id: string) =>
			enqueueOutbox("trace_export", { workspace, sessionId, turn, id }),
		enqueueEvalSettlement: (settlement: typeof EvalSettlementOutboxPayload.Type, atMs: number) =>
			enqueueOutbox("eval_settlement", settlement, atMs),
		sampleTenantOutbox,
		flushTenantOutbox,
		blocksErasure,
		countDeliverableTimeUsage,
		getDeletionMarker,
		// Old deletions may leave a free slot. Read the slot and deliveries together before acknowledging.
		deletionComplete: () =>
			getDeletionMarker() === null && getSnapshot() === null && !blocksErasure(),
		recordDeletionMarker,
		checkpointDeletion,
		clearDeletionMarker,
		eraseSessionData,
		beginDeletion,
		isRetired,
		latestTerminatedEvent,
		eraseAll,
	}
}

/** Return type of `makeSessionStore` combining core, journal, outbox, and runtime operations. */
export type SessionStore = ReturnType<typeof makeSessionStore>
