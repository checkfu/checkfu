import { CONTEXT_CHANGE_REQUEST_PREFIX } from "@checkfu/pi/session-protocol"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
	MAX_RECOVERY_STRIKES,
	RECOVERY_STRIKE_WINDOW_MS,
	acceptsModelRequest,
	buildContainerRebuildSeed,
	checkSpendAdmission,
	initialSessionCoreState,
	reduceSession,
	shouldAbortSessionSpend,
} from "../src/Session/SessionState.ts"
import type { JournalStepSummary, SessionAction } from "../src/Session/SessionState.ts"

const sessionActionArb: fc.Arbitrary<SessionAction> = fc.oneof(
	fc.record({
		type: fc.constant("enqueue_input" as const),
		inputId: fc.string({ minLength: 1, maxLength: 8 }),
	}),
	fc.record({
		type: fc.constant("start_turn" as const),
		runId: fc.string({ minLength: 1, maxLength: 8 }),
	}),
	fc.record({
		type: fc.constant("tool_started" as const),
		callId: fc.string({ minLength: 1, maxLength: 6 }),
		toolName: fc.constantFrom("bash", "read", "edit"),
		atMs: fc.integer({ min: 1000, max: 10_000_000 }),
	}),
	fc.record({
		type: fc.constant("tool_finished" as const),
		callId: fc.string({ minLength: 1, maxLength: 6 }),
	}),
	fc.record({
		type: fc.constant("step_recorded" as const),
		commitId: fc.option(fc.string({ minLength: 4, maxLength: 12 }), { nil: null }),
	}),
	fc.record({
		type: fc.constant("pause_for_action" as const),
		callIds: fc.array(fc.string({ minLength: 1, maxLength: 6 }), { minLength: 1, maxLength: 3 }),
	}),
	fc.record({
		type: fc.constant("resume_action" as const),
		callId: fc.string({ minLength: 1, maxLength: 6 }),
	}),
	fc.constant({ type: "model_started" as const }),
	fc.record({
		type: fc.constant("model_settled" as const),
		costMicroUsd: fc.option(fc.integer({ min: 0, max: 500 }), { nil: null }),
	}),
	fc.record({
		type: fc.constant("set_spend_limit" as const),
		limitMicroUsd: fc.option(fc.integer({ min: 10, max: 1000 }), { nil: undefined }),
	}),
	fc.constant({ type: "tenant_budget_stop" as const }),
	fc.record({
		type: fc.constant("recovery_strike" as const),
		atMs: fc.integer({ min: 1000, max: 10_000_000 }),
	}),
	fc.record({
		type: fc.constant("complete_turn" as const),
		stopReason: fc.constantFrom("end_turn" as const, "error" as const),
	}),
	fc.constant({ type: "interrupt_turn" as const }),
	fc.constant({ type: "archive" as const }),
)

describe("SessionState functional core (fast-check property suite)", () => {
	it("preserves all lifecycle, monotonicity, and spend invariants across random action sequences", () => {
		fc.assert(
			fc.property(
				fc.option(fc.integer({ min: 50, max: 500 }), { nil: undefined }),
				fc.array(sessionActionArb, { minLength: 1, maxLength: 80 }),
				(initialLimit, actions) => {
					let state = initialSessionCoreState(
						initialLimit === undefined ? undefined : { limitMicroUsd: initialLimit },
					)
					for (const action of actions) {
						const prev = state
						const result = reduceSession(state, action)
						state = result.state

						expect(state.turn).toBeGreaterThanOrEqual(prev.turn)
						expect(state.spend.settledMicroUsd).toBeGreaterThanOrEqual(prev.spend.settledMicroUsd)
						expect(state.spend.requestsStarted).toBeGreaterThanOrEqual(prev.spend.requestsStarted)
						expect(state.spend.requestsSettled).toBeLessThanOrEqual(state.spend.requestsStarted)
						expect(state.spend.unpricedRequests).toBeGreaterThanOrEqual(prev.spend.unpricedRequests)

						if (prev.status === "terminated") {
							expect(state.status).toBe("terminated")
						}
						if (state.status !== "running") {
							expect(state.activeRunId === null || state.status === "paused").toBe(true)
						}
						if (state.status === "idle") {
							expect(state.openToolCalls).toEqual([])
							expect(state.pendingActionCallIds).toEqual([])
						}
					}
				},
			),
			{ numRuns: 300 },
		)
	})

	it("allows parallel model calls under limit, blocks at 1x and unpriced, and aborts runaway at 2x", () => {
		let state = initialSessionCoreState({ limitMicroUsd: 100 })
		state = reduceSession(state, { type: "start_turn", runId: "run_1" }).state
		state = reduceSession(state, {
			type: "tool_started",
			callId: "c1",
			toolName: "bash",
			atMs: 1000,
		}).state

		// Two parallel calls start while unsettled.
		state = reduceSession(state, { type: "model_started" }).state
		state = reduceSession(state, { type: "model_started" }).state
		expect(state.status).toBe("running")
		expect(state.spend.requestsStarted).toBe(2)

		// First settles at 105 (>= 1x, < 2x): does not abort in-flight, refuses new starts.
		const s1 = reduceSession(state, { type: "model_settled", costMicroUsd: 105 })
		expect(s1.abortedForRunawaySpend).toBe(false)
		expect(checkSpendAdmission(s1.state.spend)).toEqual({ ok: false, stopReason: "budget_reached" })

		// Second settles at 105 (total 210 >= 2x=200): stops the turn, which runs until its ending is written.
		const s2 = reduceSession(s1.state, { type: "model_settled", costMicroUsd: 105 })
		expect(s2.abortedForRunawaySpend).toBe(true)
		expect(s2.state.status).toBe("running")
		expect(shouldAbortSessionSpend(s2.state.spend)).toBe(true)

		// Raising the limit admits nothing more into it, it cannot wait for an answer, and it is stopped once.
		const raised = reduceSession(s2.state, { type: "set_spend_limit", limitMicroUsd: 1000 }).state
		expect(checkSpendAdmission(raised.spend)).toEqual({ ok: false, stopReason: "budget_reached" })
		expect(reduceSession(raised, { type: "pause_for_action", callIds: ["c1"] }).state).toEqual(
			raised,
		)
		expect(reduceSession(raised, { type: "tenant_budget_stop" }).abortedForRunawaySpend).toBe(false)
		const ended = reduceSession(raised, {
			type: "complete_turn",
			stopReason: "budget_reached",
		}).state
		expect(ended).toMatchObject({ status: "idle", lastStopReason: "budget_reached" })
		const next = reduceSession(ended, { type: "start_turn", runId: "run_2" }).state
		expect(checkSpendAdmission(next.spend)).toEqual({ ok: true })

		// Unpriced guard: even with 0 spent, unpriced request blocks further starts under limit.
		let unpriced = initialSessionCoreState({ limitMicroUsd: 1000 })
		unpriced = reduceSession(unpriced, { type: "start_turn", runId: "run_u" }).state
		unpriced = reduceSession(unpriced, { type: "model_started" }).state
		unpriced = reduceSession(unpriced, { type: "model_settled", costMicroUsd: null }).state
		expect(checkSpendAdmission(unpriced.spend)).toEqual({
			ok: false,
			stopReason: "budget_unavailable",
		})
	})

	it("accepts a request between turns only for a context change", () => {
		const idle = initialSessionCoreState()
		const running = reduceSession(idle, { type: "start_turn", runId: "run_1" }).state
		const ended = reduceSession(running, { type: "complete_turn", stopReason: "end_turn" }).state
		const archived = reduceSession(ended, { type: "archive" }).state
		const accepted = (request_id: string) =>
			[running, ended, archived].map((state) => acceptsModelRequest(state, { request_id, turn: 1 }))
		expect(accepted("req_late")).toEqual([true, false, false])
		// A summary that the turn itself needed is one of the turn's requests.
		expect(accepted("compact_late")).toEqual([true, false, false])
		expect(accepted(`${CONTEXT_CHANGE_REQUEST_PREFIX}1`)).toEqual([true, true, false])
	})

	it("runs 500+ steps without arbitrary turn ceiling and enforces 3 recovery strikes in 15 minutes", () => {
		let state = initialSessionCoreState()
		state = reduceSession(state, { type: "start_turn", runId: "run_long" }).state
		for (let i = 0; i < 500; i += 1) {
			state = reduceSession(state, { type: "step_recorded", commitId: `commit_${i}` }).state
		}
		expect(state.status).toBe("running")
		expect(state.stepsInTurn).toBe(500)
		expect(state.headCommitId).toBe("commit_499")

		// Strike 1 & 2 keep running (reporting interrupted tools as unknown, never re-sending).
		state = reduceSession(state, {
			type: "tool_started",
			callId: "tool_x",
			toolName: "bash",
			atMs: 10_000,
		}).state
		const k1 = reduceSession(state, { type: "recovery_strike", atMs: 10_000 })
		expect(k1.failedByRecoveryExhaustion).toBe(false)
		expect(k1.interruptedToolCallIds).toEqual(["tool_x"])
		expect(k1.state.openToolCalls).toEqual([])

		const k2 = reduceSession(k1.state, { type: "recovery_strike", atMs: 20_000 })
		expect(k2.failedByRecoveryExhaustion).toBe(false)

		// Interrupted settlement preserves strikes inside the window; clean end_turn clears them.
		const afterInterrupt = reduceSession(k2.state, {
			type: "complete_turn",
			stopReason: "interrupted",
		}).state
		expect(afterInterrupt.recoveryStrikes).toHaveLength(2)
		const afterCleanTurn = reduceSession(afterInterrupt, {
			type: "complete_turn",
			stopReason: "end_turn",
		}).state
		expect(afterCleanTurn.recoveryStrikes).toEqual([])

		// Strike 3 after 15m window expires does NOT fail (only 2 strikes in window).
		const k3Later = reduceSession(k2.state, {
			type: "recovery_strike",
			atMs: 10_000 + RECOVERY_STRIKE_WINDOW_MS + 1,
		})
		expect(k3Later.failedByRecoveryExhaustion).toBe(false)
		expect(k3Later.state.recoveryStrikes).toHaveLength(2)

		// Next strike inside the same 15m window hits MAX_RECOVERY_STRIKES=3 -> fails run.
		const kFail = reduceSession(k3Later.state, {
			type: "recovery_strike",
			atMs: 10_000 + RECOVERY_STRIKE_WINDOW_MS + 5000,
		})
		expect(kFail.failedByRecoveryExhaustion).toBe(true)
		expect(kFail.state.recoveryStrikes).toHaveLength(MAX_RECOVERY_STRIKES)
		expect(kFail.state.status).toBe("idle")
		expect(kFail.state.lastStopReason).toBe("recovery_exhausted")
	})

	it("builds bounded container rebuild seed from a 2,000-step journal", () => {
		const steps: Array<JournalStepSummary> = Array.from({ length: 2000 }, (_, i) => ({
			stepSeq: i + 1,
			turn: Math.floor(i / 10) + 1,
			stepSchemaVersion: 1,
			kind: "tool_step",
			commitId: i % 5 === 0 ? `commit_${i}` : null,
			payloadJson: `{"step":${i + 1}}`,
			compactionSummary: i === 1800 ? "Compacted summary at step 1801" : null,
		}))
		const seed = buildContainerRebuildSeed(steps, 40)
		expect(seed.latestCompactionSummary).toBe("Compacted summary at step 1801")
		expect(seed.compactionStepSeq).toBe(1801)
		expect(seed.recentSteps).toHaveLength(40)
		expect(seed.recentSteps[0]?.stepSeq).toBe(1961)
		expect(seed.recentSteps.at(-1)?.stepSeq).toBe(2000)
		expect(seed.headCommitId).toBe("commit_1995")
	})
})
