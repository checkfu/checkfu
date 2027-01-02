import type { CachedTokens } from "./SessionRuntimeStore.ts"
import type { ResultTaker } from "./ProcessWakeLimit.ts"
import type { PassageRequest, HistoryPassage } from "./SessionHistory.ts"
import type { HistoryScope } from "./SharedHistory.ts"
import type { ToolUrlRequest } from "../Harness/ToolUrlRequest.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type {
	HarnessTurnTiming,
	MessageImage,
	SessionId,
	SessionRuntime,
	TextBlock,
	ToolResultContent,
} from "@checkfu/domain/Session"
import type { SummaryRefusal } from "./SessionRunner.ts"
import type {
	ContextChange,
	ContextChangeResult,
	ContextSummaryFailed,
	HistoryReadInput,
	HistorySearchInput,
	HistorySearchPage,
	HistoryTurnPage,
	RunVerification,
	RunVerifyStep,
	TurnReplayCall,
	TurnOutput,
	TurnOutputContract,
} from "@checkfu/pi/session-protocol"
import type { BeginUsageInput, ModelUsageCalls, SettleUsageInput } from "@checkfu/pi/usage"
import type { MessageRepeat, WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import type * as Effect from "effect/Effect"
import type * as Stream from "effect/Stream"
import type { SessionEventStreamChunk } from "./SessionEventBus.ts"
import type { SessionMountChange } from "./SessionMountChange.ts"
import type {
	JournalStepSummary,
	OpenSessionInput,
	SessionEnds,
	SessionAction,
	SessionCoreState,
	SessionTransitionResult,
} from "./SessionState.ts"
import type {
	BeginDeletionResult,
	EndTurnSegmentInput,
	EndTurnSegmentResult,
	ForkIdentity,
	DrainPendingInputsResult,
	ImportForkEventsOptions,
	OutboxFlushResult,
	ImportHistoryResult,
	PendingInputRow,
	SubagentSessionRow,
	SessionPendingInputPayload,
	SessionArchiving,
	ScheduleUserMessageResult,
	AgentVersionMove,
	AgentVersionMoveResult,
	SessionContextChange,
	SessionSettingsPatch,
	PendingInputCancellation,
	RuntimeSelection,
	ScheduledInputRow,
	SessionDetailsRecord,
	SessionEventPage,
	SessionRunPage,
	SessionRunCommits,
	SessionRunRecord,
	TakenInput,
	SessionEventRow,
	SessionForkExportOptions,
	SessionForkSnapshot,
	SessionMeta,
	SettledModelRequest,
	SessionSlot,
	SessionModelRequestPageItem,
	SessionModelRequestRecord,
	SessionOutputRecord,
	SessionRunBudgetReport,
	SessionSnapshot,
	TurnFailureFence,
	SessionStore,
	SessionToolConfirmationRecord,
	SessionUsageSummaryRecord,
	SubmitUserInputRequest,
	SubmitUserInputResult,
	SpentLimit,
} from "./SessionStore.ts"
import type { SubagentSpendReport } from "./SubagentSpendStore.ts"

/** Wire-safe input payload for `SessionDO.runnerSendInitialMessages`. */
interface RunnerSendInitialMessagesInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly messages: ReadonlyArray<{
		readonly text: string
		readonly blocks?: ReadonlyArray<TextBlock>
		readonly images?: ReadonlyArray<MessageImage>
		readonly incoming_event?: unknown
		readonly actor?: string
		readonly event_id?: string
		/** The ID v0.0.9 gave this message: one stored under it with the same content is this message. */
		readonly former_event_id?: string
		readonly traceparent?: string
	}>
	readonly output?: TurnOutputContract
}

/** Wire-safe outcome returned by `SessionDO.runnerSendInitialMessages`. */
interface RunnerSendInitialMessagesResult {
	readonly started: boolean
	readonly turn: number
	/** Set when the first turn did not start because the workspace runs its limit of sessions. */
	readonly concurrency_limited?: { readonly limit: number }
	/** Set when the session did not take the messages. */
	readonly refused?: MessageRefusal
}

/** Wire-safe input payload for `SessionDO.runnerSendUserMessage`. */
interface RunnerSendUserMessageInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly text: string
	readonly blocks?: ReadonlyArray<TextBlock>
	readonly images?: ReadonlyArray<MessageImage>
	readonly incoming_event?: unknown
	readonly actor?: string
	readonly traceparent?: string
	readonly event_id?: string
	readonly while_running?: "queue" | "steer"
	readonly admission?: "reject" | "queue" | "workspace_default"
	readonly output?: TurnOutputContract
	readonly verify?: RunVerifyStep
	readonly replay?: ReadonlyArray<TurnReplayCall>
}

/** Wire-safe outcome returned by `SessionDO.runnerSendUserMessage`. */
type RunnerSendUserMessageResult =
	| {
			readonly status: "ok"
			readonly event: SessionEventRow
			readonly turn: number
			readonly started: boolean
	  }
	| { readonly status: "not_found" }
	| { readonly status: "terminated" }
	| { readonly status: "workspace_paused" }
	| { readonly status: "concurrency_limited"; readonly limit: number }
	| {
			readonly status: "queue_full"
			readonly awaiting_action?: true
			readonly queue_length?: number
	  }

/** Why a session does not take a message, other than the workspace's limit of running sessions. */
export type MessageRefusal = Exclude<
	RunnerSendUserMessageResult,
	{ readonly status: "ok" | "concurrency_limited" }
>

/** Wire-safe input payload for `SessionDO.runnerSteerQueuedMessage`. */
export interface RunnerSteerQueuedMessageInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly input_id: string
}

/** Wire-safe outcome returned by `SessionDO.runnerSteerQueuedMessage`. Only `ok` moves the message. */
export type RunnerSteerQueuedMessageResult =
	| { readonly status: "ok"; readonly turn: number }
	| { readonly status: "not_waiting" }
	| { readonly status: "workspace_paused" }
	| { readonly status: "needs_own_turn" }
	| { readonly status: "other_sender" }
	| { readonly status: "no_turn" }

/** Wire-safe input payload for `SessionDO.runnerSendSystemMessage`. */
interface RunnerSendSystemMessageInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly text: string
	readonly blocks?: ReadonlyArray<TextBlock>
	readonly event_id?: string
}

/** Wire-safe outcome returned by `SessionDO.runnerSendSystemMessage`. */
type RunnerSendSystemMessageResult =
	| { readonly status: "ok"; readonly event: SessionEventRow }
	| { readonly status: "not_found" }
	| { readonly status: "terminated" }
	| { readonly status: "awaiting_action" }
	| { readonly status: "context_full" }

/** Wire-safe input payload for `SessionDO.runnerChangeContext`. */
interface RunnerChangeContextInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly change: ContextChange
	readonly idempotency?: { readonly key_hash: string; readonly fingerprint: string }
}

/** Wire-safe outcome returned by `SessionDO.runnerChangeContext`. */
type RunnerChangeContextResult =
	| {
			readonly status:
				| Exclude<
						ContextChangeResult,
						ContextSummaryFailed | "budget_reached" | "budget_unavailable"
				  >
				| "not_found"
				| "terminated"
				| "running"
				| "conflict"
	  }
	| { readonly status: "unavailable"; readonly summary?: ContextSummaryFailed }
	| { readonly status: "spend_refused"; readonly by: SummaryRefusal }

/** Wire-safe input payload for `SessionDO.runnerSendUserInterrupt`. */
interface RunnerSendUserInterruptInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly event_id?: string
	readonly expected_turn?: number
}

/** Wire-safe outcome returned by `SessionDO.runnerSendUserInterrupt`. */
type RunnerSendUserInterruptResult =
	| { readonly status: "ok"; readonly event: SessionEventRow }
	| { readonly status: "not_found" }
	| { readonly status: "terminated" }

/** Wire-safe input payload for `SessionDO.runnerAnswerToolConfirmation`. */
interface RunnerAnswerToolConfirmationInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly tool_use_id: string
	readonly actor?: string
	readonly allow: boolean
	readonly deny_message?: string | null
	readonly edited_input?: Schema.JsonObject
	readonly event_id?: string
}

/** Wire-safe outcome returned by `SessionDO.runnerAnswerToolConfirmation`. */
type RunnerAnswerToolConfirmationResult =
	| { readonly status: "ok"; readonly event: SessionEventRow; readonly resumed: boolean }
	| { readonly status: "not_found" }
	| { readonly status: "not_pending" }
	| { readonly status: "terminated" }

/** Wire-safe input payload for `SessionDO.runnerReturnCustomToolResult`. */
interface RunnerReturnCustomToolResultInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly tool_use_id: string
	readonly actor?: string
	readonly text: string
	readonly content?: ToolResultContent
	readonly images?: ReadonlyArray<MessageImage>
	readonly is_error?: boolean
	readonly event_id?: string
	/** `user.answer` when the result is an answer already checked against its ask_user question. */
	readonly source?: CustomToolResultSource
}

/** Where a custom tool result came from: a checked `user.answer`, or a plain `user.custom_tool_result`. */
export type CustomToolResultSource = "user.answer" | "user.custom_tool_result"

/**
 * Wire-safe outcome returned by `SessionDO.runnerReturnCustomToolResult`. `question` refuses a plain
 * custom tool result for an open ask_user question, which only a checked `user.answer` may answer.
 */
export type RunnerReturnCustomToolResultResult =
	| { readonly status: "ok"; readonly event: SessionEventRow; readonly resumed: boolean }
	| { readonly status: "not_found" }
	| { readonly status: "not_pending" }
	| { readonly status: "question" }
	| { readonly status: "terminated" }

/** Wire-safe outcome returned by `SessionDO.runnerWaitForTurnSettlement` (plain JSON snapshot, no `DateTime`). */
interface RunnerWaitForTurnSettlementResult {
	readonly settled: boolean
	readonly snapshot: SessionSnapshot | null
}

/** Wire-safe input payload for `SessionDO.runnerBeginModelUsage`. */
interface RunnerBeginModelUsageInput {
	readonly session_id: SessionId
	readonly workspace_id?: WorkspaceId
	readonly request_id: string
	readonly turn: number
	readonly provider: string
	readonly model: string
	readonly pricing_json?: string
	readonly max_cost_micro_usd?: number
}

/** Wire-safe outcome returned by `SessionDO.runnerBeginModelUsage`. */
type RunnerBeginModelUsageResult =
	| { readonly allowed: true; readonly capped?: true }
	| {
			readonly allowed: false
			readonly reason: "budget_reached" | "budget_unavailable" | "turn_ended" | "not_found"
	  }

/** Wire-safe input payload for `SessionDO.runnerSettleModelUsage`. */
interface RunnerSettleModelUsageInput {
	readonly session_id: SessionId
	readonly workspace_id?: WorkspaceId
	readonly agent_id?: string
	readonly request_id: string
	readonly model?: string
	readonly status: "settled" | "failed"
	readonly input_tokens: number
	readonly output_tokens: number
	readonly total_tokens: number
	readonly cost_micro_usd: number
	readonly priced: boolean
	readonly cost_reported?: boolean
	readonly cached?: CachedTokens
	readonly record_workspace_budgets?: boolean
}

/** Wire-safe outcome returned by `SessionDO.runnerSettleModelUsage`. */
interface RunnerSettleModelUsageResult {
	readonly ok: boolean
	readonly abortRunaway: boolean
}

/** A message to hold until its time, as the session's events endpoint received it. */
interface ScheduleUserMessageInput {
	readonly input_id: string
	readonly text: string
	readonly blocks: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
	readonly images: SessionPendingInputPayload["images"]
	readonly scheduled_for_ms: number
	/** Sends the message again at each of these times; `scheduled_for_ms` is the first. */
	readonly repeat?: MessageRepeat | undefined
	readonly actor?: string
	readonly traceparent?: string
}

/** Word that a process the agent left running ended, and the turn that started the process. */
interface ProcessWakeInput {
	readonly input_id: string
	readonly turn: number
	readonly text: string
}

/** RPC surface exposed by a per-session `SessionDO` Durable Object. */
export type SessionObjectShape = {
	readonly init: (
		input: Parameters<SessionStore["initSession"]>[0] & {
			/** Writes, with the session, a job that undoes the fork unless its events all arrive. */
			readonly pendingFork?: boolean
			/** Names the call that opens the session. Writes, with a new session, a job that erases it unless `beginPublish` follows. */
			readonly opening?: string
			/** Writes, with a new session, the jobs that archive it and delete it. */
			readonly ends?: SessionEnds
		},
	) => Effect.Effect<ReturnType<SessionStore["initSession"]>>
	readonly getMeta: () => Effect.Effect<SessionMeta>
	readonly getState: () => Effect.Effect<SessionCoreState>
	readonly getSnapshot: () => Effect.Effect<SessionSnapshot | null>
	/** What the session settled before its code told the session that started it. */
	readonly getUnreportedSpend: () => Effect.Effect<number>
	readonly slot: () => Effect.Effect<SessionSlot>
	readonly failInterruptedTurn: (fence: TurnFailureFence) => Effect.Effect<boolean>
	/** Writes how a segment of the running turn is over, in one transaction, and publishes its events. Repeating the call answers the same. */
	readonly endTurnSegment: (
		input: EndTurnSegmentInput,
	) => Effect.Effect<EndTurnSegmentResult | null>
	/** Archives the session, ends its turn and stores its clean-up in one write, and publishes its events. */
	readonly archive: () => Effect.Effect<SessionArchiving | null>
	readonly applyAction: (action: SessionAction) => Effect.Effect<SessionTransitionResult>
	readonly submitUserInput: (input: SubmitUserInputRequest) => Effect.Effect<SubmitUserInputResult>
	readonly listPendingInputs: (hints?: "steering") => Effect.Effect<ReadonlyArray<PendingInputRow>>
	/** Removes a message still waiting behind the running turn or scheduled for later. */
	readonly cancelPendingInput: (inputId: string) => Effect.Effect<PendingInputCancellation>
	/** Moves the session to another version of its agent, once no turn runs or waits for an answer, and publishes the event. */
	readonly moveAgentVersion: (move: AgentVersionMove) => Effect.Effect<AgentVersionMoveResult>
	/** The agent version in force at an event of the session's log. */
	readonly agentVersionAt: (seq: number) => Effect.Effect<number>
	/** Moves a waiting message to the running turn that was handed it; null when either is over. */
	readonly steerPendingInput: (
		inputId: string,
		turn: number,
	) => Effect.Effect<SessionEventRow | null>
	/** Messages held for later, soonest first. */
	readonly listScheduledInputs: () => Effect.Effect<ReadonlyArray<ScheduledInputRow>>
	/** Holds a message until `scheduled_for`, then queues it as if it was sent then. */
	readonly scheduleUserMessage: (
		input: ScheduleUserMessageInput,
	) => Effect.Effect<ScheduleUserMessageResult>
	/** Starts a turn with word that a process ended, unless none may start; false while it cannot be taken. */
	readonly wakeForProcess: (input: ProcessWakeInput) => Effect.Effect<boolean>
	/** Who takes the turn's result when it ends: the run of an automation, or the agent that started a subagent. */
	readonly resultTakenBy: (turn: number) => Effect.Effect<ResultTaker | null>
	readonly countPendingInputs: () => Effect.Effect<number>
	/** Records a session a subagent tool of this session started or sent work, under the turn that did. */
	readonly recordSubagentSession: (sessionId: string, turn: number) => Effect.Effect<void>
	/** The sessions subagent tools of this session started, oldest first. */
	readonly listSubagentSessions: () => Effect.Effect<ReadonlyArray<SubagentSessionRow>>
	/** Writes one call of an imported conversation before the session's first turn. */
	readonly importHistory: (
		input: Parameters<SessionStore["importHistory"]>[0],
	) => Effect.Effect<ImportHistoryResult>
	readonly drainPendingInputs: (input: {
		readonly runId: string
	}) => Effect.Effect<DrainPendingInputsResult>
	readonly heartbeatRun: (runId: string) => Effect.Effect<boolean>
	readonly appendEvent: (input: {
		readonly eventId: string
		readonly automationId?: string
		readonly turn: number
		readonly type: string
		readonly payload: unknown
		readonly commitId?: string | null
		/** On a settle event: the turn's final reply checked against its output schema, kept on its run. */
		readonly runOutput?: TurnOutput
		/** On a settle event: what the run's verify step found, kept on its run. */
		readonly runVerification?: RunVerification
		readonly runTiming?: HarnessTurnTiming
		/** On a `system.message`: what it adds to the session's context, once however often it is appended. */
		readonly systemMessage?: { readonly text: string; readonly length: number }
	}) => Effect.Effect<SessionEventRow>
	readonly listEvents: (options?: {
		readonly afterSeq?: number
		readonly turn?: number
		readonly limit?: number
		readonly maxBytes?: number
		readonly order?: "asc" | "desc"
		readonly types?: ReadonlyArray<string>
	}) => Effect.Effect<SessionEventPage>
	readonly getLatestSeq: () => Effect.Effect<number>
	/**
	 * Moves the heavy events of settled turns older than the newest `keepTurns` to R2, a few turns
	 * at a time; answers how many moved. Listing and fork exports read them back.
	 */
	readonly archiveTurns: (keepTurns: number) => Effect.Effect<number>
	/** Returns only actor-matched passages from this source. */
	readonly historyPassages: (
		input: PassageRequest,
	) => Effect.Effect<ReadonlyArray<HistoryPassage> | null>
	/** Resolves this reader's actor and current grant for its running turn. */
	readonly historyScope: (turn: number) => Effect.Effect<HistoryScope | null>
	/** Searches the session's earlier user and agent messages, for the agent's history tools. */
	readonly searchHistory: (input: HistorySearchInput) => Effect.Effect<HistorySearchPage>
	/** Reads one turn's user and agent messages, for the agent's history tools. */
	readonly readHistory: (input: HistoryReadInput) => Effect.Effect<HistoryTurnPage>
	readonly getRun: (turn: number) => Effect.Effect<SessionRunRecord | null>
	readonly getRunForEvent: (eventId: string) => Effect.Effect<SessionRunRecord | null>
	/** A message the session took before, null for one it does not have. */
	readonly findInput: (inputId: string) => Effect.Effect<TakenInput | null>
	/** The actor the turn's first message named, or null. */
	readonly getTurnActor: (turn: number) => Effect.Effect<string | null>
	/** What the Automation run whose budget holds the session is told about a request's turn. */
	readonly getRunBudgetReport: (
		requestId: string,
		turn: number,
	) => Effect.Effect<SessionRunBudgetReport | null>
	/** The ID of the message that started a turn. */
	readonly getTurnOpener: (turn: number) => Effect.Effect<string | null>
	readonly getFirstTurn: () => Effect.Effect<number>
	readonly readTurnEvents: (
		turn: number,
		payloadTypes?: ReadonlyArray<string>,
	) => Effect.Effect<ReadonlyArray<SessionEventRow>>
	readonly getRunCommits: (turn: number) => Effect.Effect<SessionRunCommits>
	readonly listRuns: (options?: {
		readonly afterTurn?: number
		readonly limit?: number
		readonly order?: "asc" | "desc"
		readonly handedOff?: { readonly value: boolean; readonly tools: ReadonlyArray<string> }
	}) => Effect.Effect<SessionRunPage>
	readonly subscribeEvents: (sessionId: string) => Stream.Stream<SessionEventStreamChunk>
	readonly recordStep: (input: {
		readonly runId: string
		readonly turn: number
		readonly kind: string
		readonly commitId?: string | null
		readonly payload: unknown
		readonly compactionSummary?: string | null
		readonly stepSchemaVersion?: number
	}) => Effect.Effect<JournalStepSummary>
	readonly exportForkSnapshot: (
		atSeq?: number,
		options?: SessionForkExportOptions,
	) => Effect.Effect<SessionForkSnapshot>
	readonly importForkEvents: (
		events: ReadonlyArray<SessionEventRow>,
		headCommitId: string | null,
		options?: ImportForkEventsOptions,
	) => Effect.Effect<void>
	readonly receiveTenantBudgetStop: () => Effect.Effect<SessionTransitionResult>
	readonly getDetails: () => Effect.Effect<SessionDetailsRecord>
	readonly patchDetails: (
		patch: Partial<SessionDetailsRecord>,
	) => Effect.Effect<SessionDetailsRecord>
	/** Stores settings a request changed, with those of the extended context merged into it as it is now. */
	readonly patchSettings: (
		patch: SessionSettingsPatch,
		context: SessionContextChange,
	) => Effect.Effect<void>
	readonly selectRuntime: (
		next: Pick<SessionRuntime, "harness" | "model">,
	) => Effect.Effect<RuntimeSelection>
	/** Changes one mount and leaves the others as they are. Null once stored, or why it is refused. */
	readonly changeMount: (change: SessionMountChange) => Effect.Effect<string | null>
	readonly putToolConfirmation: (input: {
		readonly id: string
		readonly turn: number
		readonly tool_use_id: string
		readonly tool_name: string
		readonly server_name?: string | null
		readonly input_json: string
		readonly input_schema_json?: string
		readonly kind: "confirmation" | "custom_tool"
		readonly expires_at?: number
	}) => Effect.Effect<SessionToolConfirmationRecord>
	readonly getToolConfirmation: (id: string) => Effect.Effect<SessionToolConfirmationRecord | null>
	/** Sends a pending custom tool call to the tool's url once and answers it with what the url returns. */
	readonly callToolUrl: (input: {
		readonly id: string
		readonly tool_use_id: string
		readonly call: ToolUrlRequest | { readonly refused: string }
	}) => Effect.Effect<void>
	/** Answers a call whose url accepted it, once, for the holder of the call's callback token. */
	readonly answerToolCallback: (input: {
		readonly tool_use_id: string
		readonly token: string
		readonly text: string
		readonly is_error: boolean
	}) => Effect.Effect<"accepted" | "unknown" | "answered" | "expired">
	readonly commitToolAnswer: (
		input: Parameters<SessionStore["commitToolAnswer"]>[0],
	) => Effect.Effect<Awaited<ReturnType<SessionStore["commitToolAnswer"]>>>
	readonly resolveToolConfirmation: (input: {
		readonly id: string
		readonly status: "approved" | "denied" | "returned" | "cancelled" | "expired"
		readonly approved?: boolean | null
		readonly result_json?: string | null
	}) => Effect.Effect<SessionToolConfirmationRecord | null>
	readonly listPendingToolConfirmations: (
		turn?: number,
	) => Effect.Effect<ReadonlyArray<SessionToolConfirmationRecord>>
	readonly putSessionOutputs: (input: {
		readonly turn: number
		readonly saved_json: string
		readonly skipped_json: string
	}) => Effect.Effect<SessionOutputRecord>
	readonly getSessionOutputs: (turn: number) => Effect.Effect<SessionOutputRecord | null>
	readonly listSessionOutputs: (options?: {
		readonly order?: "asc" | "desc"
		readonly after_turn?: number
		readonly limit?: number
	}) => Effect.Effect<{
		readonly data: ReadonlyArray<SessionOutputRecord>
		readonly next_cursor: string | null
	}>
	/** Admits one model request into the running turn under the spend guards and counts it once. */
	readonly admitModelRequest: (input: {
		readonly request_id: string
		readonly turn: number
		readonly provider: string
		readonly model: string
		readonly pricing_json?: string
		readonly workspace_budget?: "open" | "guarded"
		readonly unpriced_acks?: number
		readonly max_cost_micro_usd?: number
		/** The session's subagents were asked for what they had not reported. */
		readonly checked?: boolean
	}) => Effect.Effect<ReturnType<SessionStore["admitModelRequest"]>>
	/** Admits a request of a subagent this session started under this session's limits, and holds the most it may cost. */
	readonly admitSubagentRequest: (
		input: Parameters<SessionStore["admitSubagentRequest"]>[0],
	) => Effect.Effect<ReturnType<SessionStore["admitSubagentRequest"]>>
	/** Records what a subagent's request cost, once however often it is told. */
	readonly recordSubagentSpend: (report: SubagentSpendReport) => Effect.Effect<void>
	/** Which limit of the session or of its run is spent, its subagents' spend counted. */
	readonly spentLimit: (turn: number) => Effect.Effect<SpentLimit | null>
	readonly settleModelRequest: (input: {
		readonly request_id: string
		readonly status: "settled" | "failed"
		readonly input_tokens: number
		readonly output_tokens: number
		readonly total_tokens: number
		readonly cost_micro_usd: number
		readonly priced: boolean
		readonly cost_reported?: boolean
		readonly cached?: CachedTokens
		/** Also answers what to report to the Automation run whose budget holds the session. */
		readonly run_budget?: boolean
	}) => Effect.Effect<SettledModelRequest | null>
	readonly getModelRequest: (requestId: string) => Effect.Effect<SessionModelRequestRecord | null>
	readonly listModelRequests: (options?: {
		readonly order?: "asc" | "desc"
		readonly after?: number
		readonly limit?: number
		/** only the requests of this turn */
		readonly turn?: number
	}) => Effect.Effect<{
		readonly data: ReadonlyArray<SessionModelRequestPageItem>
		readonly next_cursor: string | null
	}>
	readonly getUsageSummary: () => Effect.Effect<SessionUsageSummaryRecord>
	readonly forkAttempt: (
		identity: ForkIdentity,
	) => Effect.Effect<"completed" | "pending" | "conflict">
	readonly readIdempotency: (
		keyHash: string,
	) => Effect.Effect<{ readonly fingerprint: string; readonly result_json: string } | null>
	readonly claimIdempotency: (input: {
		readonly key_hash: string
		readonly fingerprint: string
		readonly result_json: string
	}) => Effect.Effect<
		| { readonly status: "claimed" }
		| { readonly status: "reused"; readonly result_json: string }
		| { readonly status: "conflict" }
	>
	readonly flushTenantOutbox: () => Effect.Effect<OutboxFlushResult>
	/** Delivers the status sync of the current turn's end at once instead of after the outbox delay. */
	readonly expediteTurnEndSync: () => Effect.Effect<void>
	readonly pendingOutboxCount: () => Effect.Effect<number>
	/** Records the intent to delete before any other step, so an alarm finishes a deletion a crash cut short. */
	readonly requestDeletion: (input: { readonly workspaceId: string }) => Effect.Effect<boolean>
	/**
	 * Writes a job that lists the session and records its directory entry, which the alarm retries
	 * unless `finishPublish` follows. Returns false for a session that is missing or being deleted.
	 */
	readonly beginPublish: (fork?: ForkIdentity) => Effect.Effect<boolean>
	/** Drops the publishing job once the caller has listed the session itself. */
	readonly finishPublish: () => Effect.Effect<void>
	/** Undoes a fork whose events never all arrived; its alarm retries what fails. */
	readonly abandonFork: () => Effect.Effect<boolean>
	/** Erases the session `opener` opened when it has not reached `beginPublish`; false when there is none to erase. */
	readonly abandonOpen: (opener: string) => Effect.Effect<boolean>
	readonly beginDeletion: (input?: {
		readonly workspaceId?: string
	}) => Effect.Effect<BeginDeletionResult>
	readonly driveDeletionCleanup: () => Effect.Effect<boolean>
	/** Records that the archive's terminated webhook was delivered, so its alarm stops publishing it. */
	readonly settleArchiveWebhook: () => Effect.Effect<void>
	/**
	 * Stops an archived session's turn and discards its workspace, waiting a short while for it: true
	 * when it finished. One that takes longer goes on, and the archive alarm retries a failure.
	 */
	readonly driveArchiveTeardown: () => Effect.Effect<boolean>
	readonly erase: () => Effect.Effect<void>
	/** The opened session, or why none opens. An object on the release before leaves `existed` out. */
	readonly runnerOpenSession: (
		input: OpenSessionInput,
	) => Effect.Effect<
		(SessionSnapshot & { readonly existed?: boolean }) | { readonly refused: string }
	>
	readonly runnerSendInitialMessages: (
		input: RunnerSendInitialMessagesInput,
	) => Effect.Effect<RunnerSendInitialMessagesResult>
	readonly runnerSendUserMessage: (
		input: RunnerSendUserMessageInput,
	) => Effect.Effect<RunnerSendUserMessageResult>
	readonly runnerSteerQueuedMessage: (
		input: RunnerSteerQueuedMessageInput,
	) => Effect.Effect<RunnerSteerQueuedMessageResult>
	readonly runnerSendSystemMessage: (
		input: RunnerSendSystemMessageInput,
	) => Effect.Effect<RunnerSendSystemMessageResult>
	readonly runnerChangeContext: (
		input: RunnerChangeContextInput,
	) => Effect.Effect<RunnerChangeContextResult>
	readonly runnerSendUserInterrupt: (
		input: RunnerSendUserInterruptInput,
	) => Effect.Effect<RunnerSendUserInterruptResult>
	readonly runnerAnswerToolConfirmation: (
		input: RunnerAnswerToolConfirmationInput,
	) => Effect.Effect<RunnerAnswerToolConfirmationResult>
	readonly runnerReturnCustomToolResult: (
		input: RunnerReturnCustomToolResultInput,
	) => Effect.Effect<RunnerReturnCustomToolResultResult>
	readonly runnerArchiveSession: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
	) => Effect.Effect<SessionSnapshot | null>
	readonly runnerDeleteSession: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
	) => Effect.Effect<boolean>
	/** Starts this session's wait for a running slot, tried every few seconds until that time; null ends it. */
	readonly awaitAdmission: (expiresAt: number | null) => Effect.Effect<void>
	/** Drops the messages that waited their hour for a running slot; true while another one still waits for it. */
	readonly dropLateInputs: (nowMs: number) => Effect.Effect<boolean>
	readonly runnerWaitForTurnSettlement: (
		sessionId: string,
		turn: number,
		timeoutMs: number,
	) => Effect.Effect<RunnerWaitForTurnSettlementResult>
	readonly runnerBeginModelUsage: (
		input: RunnerBeginModelUsageInput,
	) => Effect.Effect<RunnerBeginModelUsageResult>
	readonly runnerSettleModelUsage: (
		input: RunnerSettleModelUsageInput,
	) => Effect.Effect<RunnerSettleModelUsageResult>
	/** Admits a model request a harness is about to send, called by the harness directly. */
	readonly beginModelUsage: (
		input: BeginUsageInput,
	) => Effect.Effect<typeof ModelUsageCalls.beginModelUsage.result.Type>
	/** Settles a model request a harness sent, called by the harness directly. */
	readonly settleModelUsage: (
		input: SettleUsageInput,
	) => Effect.Effect<typeof ModelUsageCalls.settleModelUsage.result.Type>
}

/** Durable Object binding for authoritative per-session state, events, and step journals. */
export class SessionDO extends Cloudflare.DurableObject<SessionDO, SessionObjectShape>()(
	"SessionDO",
) {}
