import { isContextChangeRequest } from "@checkfu/pi/session-protocol"
import type { McpServerCredential } from "@checkfu/domain/Mcp"
import type {
	MachineCredential,
	SessionId,
	SessionResource,
	SessionRuntime,
} from "@checkfu/domain/Session"
import type { PublishedTurn, Unattended } from "@checkfu/pi/session-protocol"
import type { WorkspaceId, WorkspaceModel } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import {
	MAX_RECOVERY_STRIKES,
	RECOVERY_STRIKE_WINDOW_MS,
	recordWindowedRecoveryStrike,
} from "../Sqlite/RecoveryStrikes.ts"
import type { SessionExtendedContext } from "./SessionSnapshotCodec.ts"

export { MAX_RECOVERY_STRIKES, RECOVERY_STRIKE_WINDOW_MS }

/** Current schema version stamped on rows written to the session step journal. */
export const CURRENT_STEP_SCHEMA_VERSION = 1
/** Interval in milliseconds between session recovery check alarm ticks. */
export const RECOVERY_TICK_INTERVAL_MS = 30_000
/** Configurable interval in milliseconds for `SessionDO` recovery ticks (defaults to `RECOVERY_TICK_INTERVAL_MS`). */
export const SessionRecoveryTickMs = Context.Reference<number>(
	"@checkfu/api/Session/SessionRecoveryTickMs",
	{ defaultValue: () => RECOVERY_TICK_INTERVAL_MS },
)
/** Settled-spend multiplier above the spend limit that triggers runaway session abort. */
const RUNAWAY_SPEND_MULTIPLIER = 2

/** Coarse lifecycle state of a session state machine. */
type SessionLifecycleStatus = "idle" | "running" | "paused" | "terminated"

/** Terminal reason explaining why a session turn stopped. */
export type SessionStopReason =
	| "end_turn"
	| "refusal"
	| "budget_reached"
	| "budget_unavailable"
	| "interrupted"
	| "recovery_exhausted"
	| "error"

/** The stop reasons that keep queued messages waiting until the session gets another one. */
export type HoldingStopReason = "refusal" | "budget_reached" | "budget_unavailable"

/** Returns true when queued `pending_inputs` should auto-drain after a turn stops with `reason`. */
export const isAutoDrainableStopReason = (
	reason: SessionStopReason | null,
): reason is Exclude<SessionStopReason, HoldingStopReason> | null =>
	reason === null ||
	reason === "end_turn" ||
	reason === "interrupted" ||
	reason === "error" ||
	reason === "recovery_exhausted"

/** Actual-spend counters and limits tracked inside `SessionCoreState`. */
export interface SessionSpendState {
	readonly limitMicroUsd: number | undefined
	readonly settledMicroUsd: number
	readonly requestsStarted: number
	readonly requestsSettled: number
	readonly unpricedRequests: number
	/**
	 * Set when spend reached twice the session's limit or a workspace budget's. A turn that runs then is stopped:
	 * nothing more is admitted into it, and it stays `running` until its ending is written. Cleared by the next turn.
	 */
	readonly tenantBudgetBlocked: boolean
	/** Why a spend guard refused a model request in the current turn; cleared by the next turn. */
	readonly turnSpendStop?: "budget_reached" | "budget_unavailable"
}

/** In-flight tool invocation tracked on the active session turn. */
interface OpenToolCall {
	readonly callId: string
	readonly toolName: string
	readonly startedAt: number
}

/** Authoritative pure state persisted in `SessionDO` for lifecycle, spend, and recovery tracking. */
export interface SessionCoreState {
	readonly status: SessionLifecycleStatus
	readonly turn: number
	readonly activeRunId: string | null
	readonly stepsInTurn: number
	readonly openToolCalls: ReadonlyArray<OpenToolCall>
	readonly pendingInputs: ReadonlyArray<string>
	readonly pendingActionCallIds: ReadonlyArray<string>
	readonly recoveryStrikes: ReadonlyArray<number>
	readonly spend: SessionSpendState
	readonly lastStopReason: SessionStopReason | null
	readonly headCommitId: string | null
	/** Messages that steered the current turn; they queue again if it ends without an answer. */
	readonly steered: number
}

/** Creates an idle initial `SessionCoreState` with an optional spend limit. */
export const initialSessionCoreState = (options?: {
	readonly limitMicroUsd?: number
}): SessionCoreState => ({
	status: "idle",
	turn: 0,
	activeRunId: null,
	stepsInTurn: 0,
	openToolCalls: [],
	pendingInputs: [],
	pendingActionCallIds: [],
	recoveryStrikes: [],
	spend: {
		limitMicroUsd: options?.limitMicroUsd,
		settledMicroUsd: 0,
		requestsStarted: 0,
		requestsSettled: 0,
		unpricedRequests: 0,
		tenantBudgetBlocked: false,
	},
	lastStopReason: null,
	headCommitId: null,
	steered: 0,
})

/**
 * Whether the session makes a model request now: one of its running turn, or the summary of a context change, which
 * belongs to no turn. A late request of a turn that is over is neither.
 */
export const acceptsModelRequest = (
	state: SessionCoreState,
	request: { readonly request_id: string; readonly turn: number },
): boolean =>
	isContextChangeRequest(request.request_id)
		? state.status !== "terminated"
		: state.status === "running" && state.turn === request.turn

/**
 * The turn a request's spend is reported under to the Automation run that holds the session. A run that has ended still
 * counts the first turn, but no context change, so one made after it reports as a later turn.
 */
export const budgetReportTurn = (requestId: string, turn: number): number =>
	isContextChangeRequest(requestId) ? Math.max(2, turn) : turn

/** Admission decision returned when evaluating whether a new model request may start. */
export type SpendAdmissionDecision =
	| { readonly ok: true }
	| { readonly ok: false; readonly stopReason: "budget_reached" | "budget_unavailable" }

/**
 * Non-blocking actual-spend admission (Invariant #3):
 * - Allows parallel calls while requestsStarted > requestsSettled.
 * - Guard 1: refuses when tenant budget is blocked or settled spend >= limit.
 * - A Session cap covers all past unknown prices. Workspace limits use the current Tenant decision.
 */
export const checkSpendAdmission = (
	spend: SessionSpendState,
	staleBudget = false,
): SpendAdmissionDecision => {
	if (spend.tenantBudgetBlocked) {
		return { ok: false, stopReason: "budget_reached" }
	}
	if (spend.limitMicroUsd !== undefined && spend.settledMicroUsd >= spend.limitMicroUsd) {
		return { ok: false, stopReason: "budget_reached" }
	}
	if (staleBudget || (spend.unpricedRequests > 0 && spend.limitMicroUsd !== undefined)) {
		return { ok: false, stopReason: "budget_unavailable" }
	}
	return { ok: true }
}

/** Whether spend stopped the running turn and its ending is not written yet. */
export const isStoppedBySpend = (state: SessionCoreState): boolean =>
	state.status === "running" && state.spend.tenantBudgetBlocked

/** Outcome of admitting one model request into the running turn. */
export type ModelAdmission =
	/** `capped`: a run cap, Session limit or blocking budget holds the turn's spend, which an unknown price could pass. */
	| { readonly allowed: true; readonly capped?: true }
	| {
			readonly allowed: false
			readonly reason: "budget_reached" | "budget_unavailable" | "turn_ended"
	  }

/**
 * Admission under a run's own spend cap as well as the session's: refused when what the run has spent, with its
 * requests in flight counted at the most they may cost, leaves too little for this request at its most; and refused as
 * unavailable when the request has no price, since then its cost cannot be bounded.
 */
export const checkRunSpendAdmission = (
	spend: SessionSpendState,
	staleBudget: boolean,
	runLimitMicroUsd: number,
	runSpentMicroUsd: number,
	maxCostMicroUsd: number | undefined,
): SpendAdmissionDecision => {
	const session = checkSpendAdmission(spend, staleBudget)
	if (!session.ok) {
		return session
	}
	if (runSpentMicroUsd >= runLimitMicroUsd) {
		return { ok: false, stopReason: "budget_reached" }
	}
	if (maxCostMicroUsd === undefined) {
		return { ok: false, stopReason: "budget_unavailable" }
	}
	return runSpentMicroUsd + maxCostMicroUsd > runLimitMicroUsd
		? { ok: false, stopReason: "budget_reached" }
		: { ok: true }
}

/**
 * Guard 3 (Invariant #2): aborts runaway in-flight runs/children once settled spend reaches 2x limit.
 */
export const shouldAbortSessionSpend = (spend: SessionSpendState): boolean => {
	if (spend.tenantBudgetBlocked) {
		return true
	}
	if (spend.limitMicroUsd === undefined) {
		return false
	}
	return spend.limitMicroUsd <= 0
		? spend.settledMicroUsd > 0
		: spend.settledMicroUsd >= spend.limitMicroUsd * RUNAWAY_SPEND_MULTIPLIER
}

/** Discriminated union of state-machine actions applied by `reduceSession`. */
export type SessionAction =
	| { readonly type: "input_steered" }
	| { readonly type: "enqueue_input"; readonly inputId: string }
	| {
			readonly type: "start_turn"
			readonly runId: string
			/** The turn the messages that start it were given; without one, the next. */
			readonly turn?: number
	  }
	| {
			readonly type: "tool_started"
			readonly callId: string
			readonly toolName: string
			readonly atMs: number
	  }
	| { readonly type: "tool_finished"; readonly callId: string }
	| { readonly type: "step_recorded"; readonly commitId: string | null }
	| { readonly type: "pause_for_action"; readonly callIds: ReadonlyArray<string> }
	| { readonly type: "resume_action"; readonly callId: string }
	| {
			readonly type: "model_started"
			/** The request belongs to a context change, which needs no running turn. */
			readonly contextChange?: boolean
	  }
	| { readonly type: "model_settled"; readonly costMicroUsd: number | null }
	| { readonly type: "set_spend_limit"; readonly limitMicroUsd: number | undefined }
	| { readonly type: "tenant_budget_stop" }
	| {
			readonly type: "spend_refused"
			readonly reason: "budget_reached" | "budget_unavailable"
	  }
	| { readonly type: "recovery_strike"; readonly atMs: number }
	| {
			readonly type: "complete_turn"
			readonly stopReason: SessionStopReason
			/** Messages that were sent to steer the turn and that it ended without answering. */
			readonly lateInputs?: ReadonlyArray<string>
	  }
	| { readonly type: "interrupt_turn" }
	| { readonly type: "archive" }

/** Transition output produced by `reduceSession`, including turn-claim, runaway-abort, and interruption flags. */
export interface SessionTransitionResult {
	readonly state: SessionCoreState
	readonly turnStarted: boolean
	readonly abortedForRunawaySpend: boolean
	readonly interruptedToolCallIds: ReadonlyArray<string>
	readonly failedByRecoveryExhaustion: boolean
}

/** Pure state transition function updating `SessionCoreState` for a `SessionAction`. */
export const reduceSession = (
	state: SessionCoreState,
	action: SessionAction,
): SessionTransitionResult => {
	const unchanged = (next: SessionCoreState): SessionTransitionResult => ({
		state: next,
		turnStarted: false,
		abortedForRunawaySpend: false,
		interruptedToolCallIds: [],
		failedByRecoveryExhaustion: false,
	})

	const stopForSpend = (next: SessionCoreState): SessionTransitionResult => ({
		...unchanged({ ...next, spend: { ...next.spend, tenantBudgetBlocked: true } }),
		abortedForRunawaySpend: state.status === "running" && !isStoppedBySpend(state),
	})

	if (state.status === "terminated" && action.type !== "set_spend_limit") {
		return unchanged(state)
	}

	switch (action.type) {
		case "input_steered":
			return unchanged(
				state.status === "running" ? { ...state, steered: state.steered + 1 } : state,
			)

		case "enqueue_input":
			return unchanged({
				...state,
				pendingInputs: [...state.pendingInputs, action.inputId],
			})

		case "start_turn": {
			if (state.status !== "idle") {
				return unchanged(state)
			}
			const nextInputs = state.pendingInputs.length > 0 ? state.pendingInputs.slice(1) : []
			const nextState: SessionCoreState = {
				...state,
				status: "running",
				turn: action.turn ?? state.turn + 1,
				activeRunId: action.runId,
				stepsInTurn: 0,
				openToolCalls: [],
				pendingActionCallIds: [],
				pendingInputs: nextInputs,
				lastStopReason: null,
				steered: 0,
				// Workspace budgets are asked again on the new turn's first model request, so a raised
				// limit or a new budget period lets the session run again.
				spend: {
					limitMicroUsd: state.spend.limitMicroUsd,
					settledMicroUsd: state.spend.settledMicroUsd,
					requestsStarted: state.spend.requestsStarted,
					requestsSettled: state.spend.requestsSettled,
					unpricedRequests: state.spend.unpricedRequests,
					tenantBudgetBlocked: false,
				},
			}
			return {
				state: nextState,
				turnStarted: nextState.activeRunId === action.runId,
				abortedForRunawaySpend: false,
				interruptedToolCallIds: [],
				failedByRecoveryExhaustion: false,
			}
		}

		case "tool_started":
			if (state.status !== "running") {
				return unchanged(state)
			}
			if (state.openToolCalls.some((call) => call.callId === action.callId)) {
				return unchanged(state)
			}
			return unchanged({
				...state,
				openToolCalls: [
					...state.openToolCalls,
					{ callId: action.callId, toolName: action.toolName, startedAt: action.atMs },
				],
			})

		case "tool_finished":
			return unchanged({
				...state,
				openToolCalls: state.openToolCalls.filter((call) => call.callId !== action.callId),
			})

		case "step_recorded": {
			if (state.status !== "running") {
				return unchanged(state)
			}
			return unchanged({
				...state,
				stepsInTurn: state.stepsInTurn + 1,
				headCommitId: action.commitId ?? state.headCommitId,
			})
		}

		case "pause_for_action":
			if (state.status !== "running" || isStoppedBySpend(state) || action.callIds.length === 0) {
				return unchanged(state)
			}
			return unchanged({
				...state,
				status: "paused",
				pendingActionCallIds: [...new Set([...state.pendingActionCallIds, ...action.callIds])],
			})

		case "resume_action": {
			if (state.status !== "paused") {
				return unchanged(state)
			}
			const remaining = state.pendingActionCallIds.filter((id) => id !== action.callId)
			return unchanged({
				...state,
				pendingActionCallIds: remaining,
				status: remaining.length === 0 ? "running" : "paused",
			})
		}

		case "model_started": {
			// A refused request ends the turn through its own failure; requests already sent finish.
			if (
				action.contextChange !== true &&
				(state.status !== "running" || !checkSpendAdmission(state.spend).ok)
			) {
				return unchanged(state)
			}
			return unchanged({
				...state,
				spend: {
					...state.spend,
					requestsStarted: state.spend.requestsStarted + 1,
				},
			})
		}

		case "model_settled": {
			const nextSettledCount = Math.min(
				state.spend.requestsStarted,
				state.spend.requestsSettled + 1,
			)
			const nextSpend: SessionSpendState = {
				...state.spend,
				requestsSettled: nextSettledCount,
				settledMicroUsd: state.spend.settledMicroUsd + Math.max(0, action.costMicroUsd ?? 0),
				unpricedRequests: state.spend.unpricedRequests + (action.costMicroUsd === null ? 1 : 0),
			}
			const settled = { ...state, spend: nextSpend }
			return state.status === "running" && shouldAbortSessionSpend(nextSpend)
				? stopForSpend(settled)
				: unchanged(settled)
		}

		case "set_spend_limit":
			return unchanged({
				...state,
				spend: { ...state.spend, limitMicroUsd: action.limitMicroUsd },
			})

		case "spend_refused":
			return unchanged(
				state.status === "running"
					? {
							...state,
							spend: {
								...state.spend,
								turnSpendStop: action.reason,
							},
						}
					: state,
			)

		case "tenant_budget_stop":
			return stopForSpend(state)

		case "recovery_strike": {
			if (state.status !== "running") {
				return unchanged(state)
			}
			const outcome = recordWindowedRecoveryStrike(state.recoveryStrikes, action.atMs)
			// Interrupted open tools are NEVER re-sent; report them as unknown_interrupted.
			const interruptedToolCallIds = state.openToolCalls.map((c) => c.callId)
			return {
				state: outcome.exhausted
					? {
							...state,
							status: "idle",
							activeRunId: null,
							openToolCalls: [],
							recoveryStrikes: outcome.strikes,
							lastStopReason: isStoppedBySpend(state) ? "budget_reached" : "recovery_exhausted",
						}
					: {
							...state,
							openToolCalls: [],
							recoveryStrikes: outcome.strikes,
						},
				turnStarted: false,
				abortedForRunawaySpend: false,
				interruptedToolCallIds,
				failedByRecoveryExhaustion: outcome.exhausted,
			}
		}

		case "complete_turn":
			return unchanged({
				...state,
				status: "idle",
				activeRunId: null,
				openToolCalls: [],
				pendingActionCallIds: [],
				...(action.stopReason === "end_turn" ? { recoveryStrikes: [] } : {}),
				lastStopReason: action.stopReason,
			})

		case "interrupt_turn": {
			const interruptedToolCallIds = state.openToolCalls.map((c) => c.callId)
			return {
				state: {
					...state,
					status: "idle",
					activeRunId: null,
					openToolCalls: [],
					pendingActionCallIds: [],
					lastStopReason: "interrupted",
				},
				turnStarted: false,
				abortedForRunawaySpend: false,
				interruptedToolCallIds,
				failedByRecoveryExhaustion: false,
			}
		}

		case "archive":
			return {
				state: {
					...state,
					status: "terminated",
					activeRunId: null,
					openToolCalls: [],
					pendingActionCallIds: [],
					pendingInputs: [],
				},
				turnStarted: false,
				abortedForRunawaySpend: false,
				interruptedToolCallIds: state.openToolCalls.map((c) => c.callId),
				failedByRecoveryExhaustion: false,
			}
	}
}

/** Summarized step journal row used when reconstructing session execution history. */
export interface JournalStepSummary {
	readonly stepSeq: number
	readonly turn: number
	readonly stepSchemaVersion: number
	readonly kind: string
	readonly commitId: string | null
	readonly payloadJson: string
	readonly compactionSummary: string | null
}

/** Bounded compaction summary, recent steps, and head commit used to rebuild a lost container. */
export interface ContainerRebuildSeed {
	readonly latestCompactionSummary: string | null
	readonly compactionStepSeq: number | null
	readonly recentSteps: ReadonlyArray<JournalStepSummary>
	readonly headCommitId: string | null
}

/**
 * Rebuild fidelity contract (PR 1.4): if vendor harness home cache is lost on a 2,000-step session,
 * seed the replacement container with the latest compaction summary + bounded recent uncompacted
 * steps + pinned RepoLineageDO head commit ID.
 */
export const buildContainerRebuildSeed = (
	steps: ReadonlyArray<JournalStepSummary>,
	maxRecentSteps = 40,
): ContainerRebuildSeed => {
	let latestCompactionIndex = -1
	let headCommitId: string | null = null
	for (let i = 0; i < steps.length; i += 1) {
		const step = steps[i]
		if (step === undefined) {
			continue
		}
		if (step.commitId !== null) {
			headCommitId = step.commitId
		}
		if (step.compactionSummary !== null && step.compactionSummary.length > 0) {
			latestCompactionIndex = i
		}
	}
	const compactionStep = latestCompactionIndex >= 0 ? steps[latestCompactionIndex] : undefined
	const afterCompaction =
		latestCompactionIndex >= 0 ? steps.slice(latestCompactionIndex + 1) : steps
	const recentSteps =
		afterCompaction.length > maxRecentSteps
			? afterCompaction.slice(afterCompaction.length - maxRecentSteps)
			: afterCompaction
	return {
		latestCompactionSummary: compactionStep?.compactionSummary ?? null,
		compactionStepSeq: compactionStep?.stepSeq ?? null,
		recentSteps,
		headCommitId,
	}
}

/** The agent, environment and model a new session shares with an existing one. */
export const sameAgentAs = (meta: {
	readonly agentId: string
	readonly agentVersion: number
	readonly environmentId: string
	readonly harness: string
	readonly model: string
}): Pick<
	OpenSessionInput,
	"agent_id" | "agent_version" | "environment_id" | "harness" | "model"
> => ({
	agent_id: meta.agentId,
	agent_version: meta.agentVersion,
	environment_id: meta.environmentId,
	harness: meta.harness,
	model: meta.model,
})

/** When a session made for one request ends by itself, in case the request does not live to end it. */
export interface SessionEnds {
	/** When it is archived, which stops a run still going. */
	readonly archive_at: number
	readonly delete_at: number
}

/** Input payload required to initialize and open a new session. */
export interface OpenSessionInput {
	readonly created_by_member?: string | null
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly agent_id: string
	readonly agent_version: number
	readonly environment_id: string
	readonly harness: string
	readonly model: string
	readonly title: string | null
	readonly metadata_json: string
	readonly overrides_json?: string
	readonly resources: ReadonlyArray<SessionResource>
	readonly mcp_server_credentials: ReadonlyArray<McpServerCredential>
	readonly machine_credentials: ReadonlyArray<MachineCredential>
	readonly vault_ids: ReadonlyArray<string>
	readonly model_spend_limit_micro_usd?: number
	/** The pinned agent version's default spend limit, which the session takes when it sets none of its own. */
	readonly agent_default_model_spend_limit_micro_usd: number | null
	readonly key?: string
	readonly lineage_id?: string
	readonly ref_name?: string
	readonly parent_session_id?: string | null
	/** The workspace commit the session's machine starts from: a subagent's, its parent's last save. */
	readonly head_commit_id?: string
	readonly automation_run?: SessionExtendedContext["automation_run"]
	readonly budget_run_id?: string
	readonly ends_run_id?: string
	readonly channel_conversation?: string
	/** The workspace model a fork or a subagent's copy keeps; read from the workspace when the model names it. */
	readonly workspace_model?: WorkspaceModel
	/** The one vault where a link the person in the conversation is handed saves their account. */
	readonly connect_vault?: string
	/** Where such a link of a session made by API is served and returns to. A channel's session asks its channel. */
	readonly connect_link?: { readonly origin: string; readonly return_url: string | null }
	readonly unattended?: Unattended
	readonly runtime?: SessionRuntime
	/** What a fork keeps of its source's conversation: its turns through `turn`. */
	readonly inherited?: {
		readonly turn: number
		readonly published: ReadonlyArray<PublishedTurn>
		/** The source could not hand over its context, so the first turn starts from `published`. */
		readonly seed_published: boolean
		readonly system_messages: ReadonlyArray<string>
		readonly system_context_length: number
	}
	readonly idempotency?: {
		readonly key_hash: string
		readonly fingerprint: string
		readonly result_json?: string
	}
	readonly ends?: SessionEnds
}
