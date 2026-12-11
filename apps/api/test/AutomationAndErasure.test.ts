import { describe, expect, it } from "vitest"
import { runDurableErasure } from "../src/Erasure/DurableErasure.ts"
import type { ErasureProgress } from "../src/Erasure/DurableErasure.ts"
import { makeRepoStore, sessionDepCacheKey } from "../src/Repo/RepoStore.ts"
import { assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import {
	AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN_MIGRATIONS,
} from "../src/Workflow/AutomationMigrations.ts"
import { makeAutomationRunStore, makeAutomationStore } from "../src/Workflow/AutomationStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("AutomationDO, AutomationRunDO, and Durable Erasure", () => {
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

	it("resumptively erases sessions, harness-home refs, dep caches, spillover, and automations without harming surviving forks", async () => {
		const repoDb = makeTestDoSql()
		const r2 = new Map<string, Uint8Array>()
		try {
			const repo = makeRepoStore(repoDb.sql, {
				put: async (key, bytes) => {
					r2.set(key, Uint8Array.from(bytes))
				},
				get: async (key) => r2.get(key) ?? null,
				deleteMany: async (keys) => {
					for (const key of keys) {
						r2.delete(key)
					}
				},
			})
			repo.ensureLineage("t_acme", "lin_1")

			// Commit shared file on parent + fork, plus parent-only & harness-home-only blobs.
			const shared = await repo.applyFileChanges({
				refName: "refs/heads/sess_parent",
				author: "agent",
				message: "shared",
				writes: [{ path: "shared.txt", bytes: new TextEncoder().encode("keep-for-fork") }],
			})
			repo.forkRef({ sourceCommitId: shared.commit.commitId, newRefName: "refs/forks/sess_fork" })
			await repo.applyFileChanges({
				refName: "refs/heads/sess_parent",
				author: "agent",
				message: "parent-only",
				writes: [{ path: "secret.txt", bytes: new TextEncoder().encode("delete-me") }],
			})
			await repo.applyFileChanges({
				refName: "refs/harness-home/sess_parent",
				author: "harness",
				message: "claude home",
				writes: [{ path: ".claude/history.jsonl", bytes: new TextEncoder().encode("transcript") }],
			})
			await repo.flushR2Outbox()

			// Seed per-session dep cache and spillover objects in R2.
			const depKey = sessionDepCacheKey("t_acme", "sess_parent")
			r2.set(depKey, new Uint8Array([1, 2, 3]))
			r2.set("session-spillover/t_acme/sess_parent/evt_1.json", new Uint8Array([4, 5]))

			const erasedLog: Array<string> = []
			let lastProgress: ErasureProgress | undefined
			let failOnce = true

			const ports = {
				eraseSessionDO: async (id: string) => {
					if (failOnce) {
						failOnce = false
						throw new Error("simulated crash mid-erasure")
					}
					erasedLog.push(`session:${id}`)
				},
				eraseAutomationDO: async (id: string) => {
					erasedLog.push(`automation:${id}`)
				},
				eraseAutomationRunDO: async (id: string) => {
					erasedLog.push(`run:${id}`)
				},
				deleteRepoRefsAndGc: async (_lineageId: string, refs: ReadonlyArray<string>) => {
					for (const ref of refs) {
						repo.deleteRef(ref)
					}
					const gc = await repo.collectGarbage()
					return { deletedBlobs: gc.deletedBlobs }
				},
				deleteR2Keys: async (keys: ReadonlyArray<string>) => {
					for (const key of keys) {
						r2.delete(key)
					}
				},
				deleteR2Prefix: async (prefix: string) => {
					let count = 0
					for (const key of r2.keys()) {
						if (key.startsWith(prefix)) {
							r2.delete(key)
							count += 1
						}
					}
					return count
				},
				deleteSessionIndex: async (id: string) => {
					erasedLog.push(`index:${id}`)
				},
				recordProgress: async (progress: ErasureProgress) => {
					lastProgress = progress
				},
			}

			const targets = {
				tenantId: "t_acme",
				sessions: [
					{
						sessionId: "sess_parent",
						lineageId: "lin_1",
						refName: "refs/heads/sess_parent",
						harnessHomeRef: "refs/harness-home/sess_parent",
					},
				],
				automationIds: ["auto_1"],
				automationRunIds: ["run_1"],
			}

			// First run crashes mid-way after Repo GC + dep cache delete.
			await expect(runDurableErasure(targets, ports)).rejects.toThrow(/simulated crash/)
			expect(lastProgress?.gcLineages).toEqual(["lin_1"])

			// Resuming finishes cleanly without re-running completed stages.
			const final = await runDurableErasure(targets, ports, lastProgress)
			expect(final.erasedSessions).toEqual(["sess_parent"])
			expect(final.erasedAutomations).toEqual(["auto_1"])
			expect(final.erasedRuns).toEqual(["run_1"])
			expect(final.deletedRepoBlobs).toBe(2) // secret.txt + .claude/history.jsonl
			expect(final.deletedSpilloverObjects).toBe(1)
			expect(r2.has(depKey)).toBe(false)
			expect(erasedLog).toEqual([
				"session:sess_parent",
				"index:sess_parent",
				"run:run_1",
				"automation:auto_1",
			])

			// Surviving fork still reads its shared file 100% intact!
			const forkFile = await repo.readFileAtRef("refs/forks/sess_fork", "shared.txt")
			expect(new TextDecoder().decode(forkFile!.bytes)).toBe("keep-for-fork")
		} finally {
			repoDb.close()
		}
	})
})
