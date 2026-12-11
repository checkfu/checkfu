export const CURRENT_STEP_SCHEMA_VERSION = 1
export const RECOVERY_STRIKE_WINDOW_MS = 15 * 60 * 1000
export const MAX_RECOVERY_STRIKES = 3
export const RECOVERY_TICK_INTERVAL_MS = 30_000
export const RUNAWAY_SPEND_MULTIPLIER = 2
export const MAX_PARALLEL_CHILDREN = 16

export const ACTIVE_HARNESSES = [
	"pi",
	"deepseek",
	"opencode",
	"claude-code",
	"codex",
	"custom",
] as const
export type ActiveHarness = (typeof ACTIVE_HARNESSES)[number]

export const PARKED_HARNESSES = ["antigravity", "grok-build"] as const
export type ParkedHarness = (typeof PARKED_HARNESSES)[number]

export const isActiveHarness = (harness: string): harness is ActiveHarness =>
	(ACTIVE_HARNESSES as ReadonlyArray<string>).includes(harness)

export const isParkedHarness = (harness: string): harness is ParkedHarness =>
	(PARKED_HARNESSES as ReadonlyArray<string>).includes(harness)

export type SessionLifecycleStatus = "idle" | "running" | "paused" | "terminated"

export type SessionStopReason =
	| "end_turn"
	| "budget_reached"
	| "budget_unavailable"
	| "max_steps"
	| "interrupted"
	| "recovery_exhausted"
	| "error"

export interface SessionSpendState {
	readonly limitMicroUsd: number | undefined
	readonly settledMicroUsd: number
	readonly requestsStarted: number
	readonly requestsSettled: number
	readonly unpricedRequests: number
	readonly tenantBudgetBlocked: boolean
}

export interface OpenToolCall {
	readonly callId: string
	readonly toolName: string
	readonly startedAt: number
}

export interface SessionCoreState {
	readonly status: SessionLifecycleStatus
	readonly turn: number
	readonly activeRunId: string | null
	readonly stepsInTurn: number
	readonly maxSteps: number | undefined
	readonly openToolCalls: ReadonlyArray<OpenToolCall>
	readonly pendingInputs: ReadonlyArray<string>
	readonly pendingActionCallIds: ReadonlyArray<string>
	readonly recoveryStrikes: ReadonlyArray<number>
	readonly spend: SessionSpendState
	readonly lastStopReason: SessionStopReason | null
	readonly headCommitId: string | null
}

export const initialSessionCoreState = (options?: {
	readonly limitMicroUsd?: number
	readonly maxSteps?: number
}): SessionCoreState => ({
	status: "idle",
	turn: 0,
	activeRunId: null,
	stepsInTurn: 0,
	maxSteps: options?.maxSteps,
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
})

export type SpendAdmissionDecision =
	| { readonly ok: true }
	| { readonly ok: false; readonly stopReason: "budget_reached" | "budget_unavailable" }

/**
 * Non-blocking actual-spend admission (Invariant #2):
 * - Allows parallel calls while requestsStarted > requestsSettled.
 * - Guard 1: refuses when tenant budget is blocked or settled spend >= limit.
 * - Guard 2: refuses when unpricedRequests > 0 under an active spend limit.
 */
export const checkSpendAdmission = (spend: SessionSpendState): SpendAdmissionDecision => {
	if (spend.tenantBudgetBlocked) {
		return { ok: false, stopReason: "budget_reached" }
	}
	if (spend.limitMicroUsd === undefined) {
		return { ok: true }
	}
	if (spend.settledMicroUsd >= spend.limitMicroUsd) {
		return { ok: false, stopReason: "budget_reached" }
	}
	if (spend.unpricedRequests > 0) {
		return { ok: false, stopReason: "budget_unavailable" }
	}
	return { ok: true }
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

export type SessionAction =
	| { readonly type: "enqueue_input"; readonly inputId: string }
	| { readonly type: "start_turn"; readonly runId: string }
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
	| { readonly type: "model_started" }
	| { readonly type: "model_settled"; readonly costMicroUsd: number | null }
	| { readonly type: "set_spend_limit"; readonly limitMicroUsd: number | undefined }
	| { readonly type: "tenant_budget_stop" }
	| { readonly type: "recovery_strike"; readonly atMs: number }
	| { readonly type: "complete_turn"; readonly stopReason: SessionStopReason }
	| { readonly type: "interrupt_turn" }
	| { readonly type: "archive" }

export interface SessionTransitionResult {
	readonly state: SessionCoreState
	readonly abortedForRunawaySpend: boolean
	readonly interruptedToolCallIds: ReadonlyArray<string>
	readonly failedByRecoveryExhaustion: boolean
}

export const reduceSession = (
	state: SessionCoreState,
	action: SessionAction,
): SessionTransitionResult => {
	const unchanged = (next: SessionCoreState): SessionTransitionResult => ({
		state: next,
		abortedForRunawaySpend: false,
		interruptedToolCallIds: [],
		failedByRecoveryExhaustion: false,
	})

	if (state.status === "terminated" && action.type !== "set_spend_limit") {
		return unchanged(state)
	}

	switch (action.type) {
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
			return unchanged({
				...state,
				status: "running",
				turn: state.turn + 1,
				activeRunId: action.runId,
				stepsInTurn: 0,
				openToolCalls: [],
				pendingActionCallIds: [],
				pendingInputs: nextInputs,
				lastStopReason: null,
			})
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
			const nextSteps = state.stepsInTurn + 1
			const hitMaxSteps = state.maxSteps !== undefined && nextSteps >= state.maxSteps
			return unchanged({
				...state,
				stepsInTurn: nextSteps,
				headCommitId: action.commitId ?? state.headCommitId,
				...(hitMaxSteps
					? {
							status: "idle" as const,
							activeRunId: null,
							openToolCalls: [],
							lastStopReason: "max_steps" as const,
						}
					: {}),
			})
		}

		case "pause_for_action":
			if (state.status !== "running" || action.callIds.length === 0) {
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
			if (state.status !== "running") {
				return unchanged(state)
			}
			const admission = checkSpendAdmission(state.spend)
			if (!admission.ok) {
				return unchanged({
					...state,
					status: "idle",
					activeRunId: null,
					openToolCalls: [],
					lastStopReason: admission.stopReason,
				})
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
			const runaway = state.status === "running" && shouldAbortSessionSpend(nextSpend)
			return {
				state: runaway
					? {
							...state,
							status: "idle",
							activeRunId: null,
							openToolCalls: [],
							spend: nextSpend,
							lastStopReason: "budget_reached",
						}
					: { ...state, spend: nextSpend },
				abortedForRunawaySpend: runaway,
				interruptedToolCallIds: runaway ? state.openToolCalls.map((c) => c.callId) : [],
				failedByRecoveryExhaustion: false,
			}
		}

		case "set_spend_limit":
			return unchanged({
				...state,
				spend: { ...state.spend, limitMicroUsd: action.limitMicroUsd },
			})

		case "tenant_budget_stop": {
			const nextSpend: SessionSpendState = { ...state.spend, tenantBudgetBlocked: true }
			const wasRunning = state.status === "running"
			return {
				state: wasRunning
					? {
							...state,
							status: "idle",
							activeRunId: null,
							openToolCalls: [],
							spend: nextSpend,
							lastStopReason: "budget_reached",
						}
					: { ...state, spend: nextSpend },
				abortedForRunawaySpend: wasRunning,
				interruptedToolCallIds: wasRunning ? state.openToolCalls.map((c) => c.callId) : [],
				failedByRecoveryExhaustion: false,
			}
		}

		case "recovery_strike": {
			if (state.status !== "running") {
				return unchanged(state)
			}
			const cutoff = action.atMs - RECOVERY_STRIKE_WINDOW_MS
			const windowStrikes = [...state.recoveryStrikes.filter((ts) => ts >= cutoff), action.atMs]
			// Interrupted open tools are NEVER re-sent; report them as unknown_interrupted.
			const interruptedToolCallIds = state.openToolCalls.map((c) => c.callId)
			const exhausted = windowStrikes.length >= MAX_RECOVERY_STRIKES
			return {
				state: exhausted
					? {
							...state,
							status: "idle",
							activeRunId: null,
							openToolCalls: [],
							recoveryStrikes: windowStrikes,
							lastStopReason: "recovery_exhausted",
						}
					: {
							...state,
							openToolCalls: [],
							recoveryStrikes: windowStrikes,
						},
				abortedForRunawaySpend: false,
				interruptedToolCallIds,
				failedByRecoveryExhaustion: exhausted,
			}
		}

		case "complete_turn":
			return unchanged({
				...state,
				status: "idle",
				activeRunId: null,
				openToolCalls: [],
				pendingActionCallIds: [],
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
				abortedForRunawaySpend: false,
				interruptedToolCallIds: state.openToolCalls.map((c) => c.callId),
				failedByRecoveryExhaustion: false,
			}
	}
}

export interface JournalStepSummary {
	readonly stepSeq: number
	readonly turn: number
	readonly stepSchemaVersion: number
	readonly kind: string
	readonly commitId: string | null
	readonly payloadJson: string
	readonly compactionSummary: string | null
}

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
