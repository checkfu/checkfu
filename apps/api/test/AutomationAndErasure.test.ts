import { describe, expect, it } from "vitest"
import { assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import {
	AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN_MIGRATIONS,
} from "../src/Workflow/AutomationMigrations.ts"
import { makeAutomationRunStore, makeAutomationStore } from "../src/Workflow/AutomationStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("AutomationDO and AutomationRunDO", () => {
	it("persists schedule slots, polling cursors, admission caps, and reuse_key sessions across 10 firings", () => {
		expect(() => assertMonotonicMigrations(AUTOMATION_MIGRATIONS)).not.toThrow()
		expect(() => assertMonotonicMigrations(AUTOMATION_RUN_MIGRATIONS)).not.toThrow()

		const { sql, close } = makeTestDoSql()
		const clock = 1_000_000
		try {
			const auto = makeAutomationStore(sql, () => clock)
			auto.upsertConfig({
				automationId: "auto_1",
				tenantId: "t_acme",
				name: "Daily triage",
				status: "active",
				graphJson: '{"nodes":[]}',
				maxConcurrency: 2,
				reuseKey: "triage-thread",
				scheduleCron: "0 9 * * *",
			})

			// Deterministic schedule slot claiming prevents double-fires.
			const firstClaim = auto.claimScheduledSlot({
				scheduledForMs: 1_700_000_000_000,
				runId: "run_1",
			})
			const dupClaim = auto.claimScheduledSlot({
				scheduledForMs: 1_700_000_000_000,
				runId: "run_dup",
			})
			expect(firstClaim.claimed).toBe(true)
			expect(dupClaim).toEqual({ claimed: false, slotId: firstClaim.slotId, runId: "run_1" })

			// Durable polling cursors outlive runs.
			expect(auto.getPollingCursor("github:issues")).toBeNull()
			auto.setPollingCursor("github:issues", "cursor_42")
			expect(auto.getPollingCursor("github:issues")).toBe("cursor_42")

			// Admission concurrency cap (max 2) + release.
			expect(auto.admitRun({ runId: "run_1", slotId: firstClaim.slotId })).toEqual({
				admitted: true,
				activeCount: 1,
			})
			expect(auto.admitRun({ runId: "run_2" })).toEqual({ admitted: true, activeCount: 2 })
			expect(auto.admitRun({ runId: "run_3" })).toEqual({
				admitted: false,
				reason: "at_capacity",
				activeCount: 2,
			})
			auto.releaseRun("run_1", "completed")
			expect(auto.admitRun({ runId: "run_3" })).toEqual({ admitted: true, activeCount: 2 })

			// reuse_key keeps continuous session identity across 10 scheduled firings.
			const seenSessions = new Set<string>()
			for (let firing = 0; firing < 10; firing += 1) {
				const bound = auto.resolveOrBindReusableSession(
					"triage-thread",
					() => `sess_firing_${firing}`,
				)
				seenSessions.add(bound.sessionId)
				expect(bound.reused).toBe(firing > 0)
			}
			expect([...seenSessions]).toEqual(["sess_firing_0"])
		} finally {
			close()
		}
	})

	it("tracks versioned steps, durable waits/signals, fork/join branches, and 3-strike recovery in AutomationRunDO", () => {
		const { sql, close } = makeTestDoSql()
		const clock = 50_000
		try {
			const run = makeAutomationRunStore(sql, () => clock)
			run.initRun({
				runId: "run_99",
				automationId: "auto_1",
				tenantId: "t_acme",
				triggerJson: '{"kind":"schedule"}',
				graphJson: '{"nodes":["a","b"]}',
			})
			run.recordStep({
				nodeId: "node_a",
				status: "completed",
				inputJson: "{}",
				outputJson: '{"ok":true}',
				stepSchemaVersion: 1,
			})

			// Durable wait parks run ($0 compute) and resumes on signal.
			run.openWait({
				waitId: "wait_approval",
				nodeId: "node_b",
				kind: "approval",
				deadlineAt: clock + 60_000,
			})
			expect(run.getRun()?.status).toBe("waiting")
			expect(run.resolveWait("wait_approval", '{"approved":true}')).toBe(true)
			expect(run.getRun()?.status).toBe("running")

			// Parallel fork branches settle cleanly.
			run.openForkBranch("br_1", "fork_1")
			run.openForkBranch("br_2", "fork_1")
			expect(run.settleForkBranch("br_1", "completed", '{"v":1}')).toEqual({ allSettled: false })
			expect(run.settleForkBranch("br_2", "completed", '{"v":2}')).toEqual({ allSettled: true })

			// 3 recovery strikes in 15m window fails the run cleanly.
			expect(run.recordRecoveryStrike(clock + 1000)).toEqual({
				exhausted: false,
				strikesInWindow: 1,
			})
			expect(run.recordRecoveryStrike(clock + 2000)).toEqual({
				exhausted: false,
				strikesInWindow: 2,
			})
			expect(run.recordRecoveryStrike(clock + 3000)).toEqual({
				exhausted: true,
				strikesInWindow: 3,
			})
			expect(run.getRun()?.status).toBe("failed")
			expect(run.getRun()?.error).toContain("3 strikes")
		} finally {
			close()
		}
	})
})
