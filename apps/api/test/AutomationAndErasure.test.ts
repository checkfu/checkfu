import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { ProviderCredentialId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import {
	RECOVERY_STRIKE_WINDOW_MS,
	recordWindowedRecoveryStrike,
} from "../src/Sqlite/RecoveryStrikes.ts"
import {
	AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN_MIGRATIONS,
} from "../src/Workflow/AutomationMigrations.ts"
import { makeAutomationModelService } from "../src/Workflow/AutomationModel.ts"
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
				runId: "run_1",
			})
			// A second start for the same slot, such as a repeated webhook delivery, names the first run.
			expect(auto.admitRun({ runId: "run_dup", slotId: firstClaim.slotId })).toEqual({
				admitted: false,
				reason: "duplicate",
				runId: "run_1",
			})
			expect(auto.admitRun({ runId: "run_2" })).toEqual({
				admitted: true,
				activeCount: 2,
				runId: "run_2",
			})
			expect(auto.admitRun({ runId: "run_3" })).toEqual({
				admitted: false,
				reason: "at_capacity",
				activeCount: 2,
			})
			auto.releaseRun("run_1", "completed")
			expect(auto.admitRun({ runId: "run_3" })).toEqual({
				admitted: true,
				activeCount: 2,
				runId: "run_3",
			})
			// Runs admitted without an ID take consecutive run numbers.
			auto.releaseRun("run_2", "completed")
			auto.releaseRun("run_3", "completed")
			expect([auto.admitRun({}), auto.admitRun({})]).toEqual([
				{ admitted: true, activeCount: 1, runId: "arun_auto_1_1", runNumber: 1 },
				{ admitted: true, activeCount: 2, runId: "arun_auto_1_2", runNumber: 2 },
			])
			expect(auto.getDetails().runs_count).toBe(2)
			auto.releaseRun("arun_auto_1_1", "completed")
			auto.releaseRun("arun_auto_1_2", "completed")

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

			// Dead inbound_bindings table is dropped by migration v3.
			const tables = new Set(
				Array.from(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'"), (row) =>
					String(row["name"]),
				),
			)
			expect(tables.has("inbound_bindings")).toBe(false)
		} finally {
			close()
		}
	})

	it("claims a run's dispatch marker once, until the run is erased", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const run = makeAutomationRunStore(sql, () => 1000)
			expect(run.isDispatchClaimed("run_1/write/script-writes")).toBe(false)
			expect(run.claimDispatch("run_1/write/script-writes")).toBe(true)
			expect(run.claimDispatch("run_1/write/script-writes")).toBe(false)
			expect(run.isDispatchClaimed("run_1/write/script-writes")).toBe(true)
			expect(run.isDispatchClaimed("run_1/other/script-writes")).toBe(false)
			run.eraseAll()
			expect(run.isDispatchClaimed("run_1/write/script-writes")).toBe(false)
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

			// Dead run_traces table is dropped by migration v3.
			const tables = new Set(
				Array.from(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'"), (row) =>
					String(row["name"]),
				),
			)
			expect(tables.has("run_traces")).toBe(false)
		} finally {
			close()
		}
	})

	it("keeps run progress larger than one Durable Object row and erases it", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const run = makeAutomationRunStore(sql, () => 1)
			// Three-byte characters with a surrogate pair at each chunk edge.
			const output = "ࠀ".repeat(512 * 1024 - 1) + "\u{1F600}".repeat(300_000)
			const progress = JSON.stringify({ steps: [{ node: "large", output }] })
			run.patchDetails({ progress_json: progress, position_json: '{"public_status":"running"}' })
			expect(run.getDetails().progress_json).toBe(progress)
			run.patchDetails({ position_json: '{"public_status":"succeeded"}' })
			expect(run.getDetails()).toMatchObject({
				progress_json: progress,
				position_json: '{"public_status":"succeeded"}',
			})
			run.patchDetails({ progress_json: '{"steps":[]}' })
			expect(run.getDetails().progress_json).toBe('{"steps":[]}')
			run.patchDetails({ progress_json: progress })
			run.eraseAll()
			expect(run.getDetails().progress_json).toBe("{}")
		} finally {
			close()
		}
	})

	it("prunes expired crash-recovery strikes outside the rolling window", () => {
		const s1 = recordWindowedRecoveryStrike([], 1000)
		expect(s1).toEqual({ strikes: [1000], strikesInWindow: 1, exhausted: false })
		const s2 = recordWindowedRecoveryStrike(s1.strikes, 2000)
		expect(s2).toEqual({ strikes: [1000, 2000], strikesInWindow: 2, exhausted: false })
		const afterWindow = 1000 + RECOVERY_STRIKE_WINDOW_MS + 1
		const s3 = recordWindowedRecoveryStrike(s2.strikes, afterWindow)
		expect(s3).toEqual({ strikes: [2000, afterWindow], strikesInWindow: 2, exhausted: false })
		const s4 = recordWindowedRecoveryStrike(s3.strikes, afterWindow + 10)
		expect(s4.exhausted).toBe(true)
		expect(s4.strikesInWindow).toBe(3)
	})

	it("blocks AutomationModel calls before provider dispatch when workspace budget is reached", async () => {
		const workspaceId = Schema.decodeSync(WorkspaceId)("ws_default")
		const credentialId = Schema.decodeSync(ProviderCredentialId)(
			"pcrd_00000000000000000000000000000001",
		)
		let dispatched = 0
		const blockedModel = makeAutomationModelService({
			dispatch: () =>
				Effect.sync(() => {
					dispatched += 1
					return { status: 200, text: "" }
				}),
			isBudgetBlocked: () => Effect.succeed(true),
		})
		const refusedExit = await Effect.runPromiseExit(
			blockedModel.complete({
				workspace_id: workspaceId,
				request: {
					model: "openai/gpt-4.1-mini",
					provider_credential_id: credentialId,
					prompt: "Summarize status",
				},
			}),
		)
		expect(Exit.isFailure(refusedExit)).toBe(true)
		expect(dispatched).toBe(0)
		if (Exit.isFailure(refusedExit)) {
			expect(String(refusedExit.cause)).toContain("budget_reached")
		}

		const allowedModel = makeAutomationModelService({
			dispatch: () =>
				Effect.sync(() => {
					dispatched += 1
					return {
						status: 200,
						text: JSON.stringify({
							choices: [{ finish_reason: "stop", message: { content: "All green" } }],
							usage: { prompt_tokens: 10, completion_tokens: 4 },
						}),
					}
				}),
			isBudgetBlocked: () => Effect.succeed(false),
		})
		const result = await Effect.runPromise(
			allowedModel.complete({
				workspace_id: workspaceId,
				request: {
					model: "openai/gpt-4.1-mini",
					provider_credential_id: credentialId,
					prompt: "Summarize status",
				},
			}),
		)
		expect(dispatched).toBe(1)
		expect(result).toEqual({ output: "All green", input_tokens: 10, output_tokens: 4 })
	})

	it("keeps Workflow modules on shared Sqlite alarm/recovery helpers and public SessionRunner entry points", () => {
		const workflowDir = resolve(import.meta.dirname, "../src/Workflow")
		const files = readdirSync(workflowDir).filter((name) => name.endsWith(".ts"))
		const violations: Array<string> = []

		for (const file of files) {
			const source = readFileSync(join(workflowDir, file), "utf8")
			if (file !== "AutomationMigrations.ts") {
				if (/\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:inbound_bindings|run_traces)\b/iu.test(source)) {
					violations.push(`${file} references dropped workflow table`)
				}
				if (/CREATE\s+TABLE\b.*alarm/iu.test(source) || /CREATE\s+TABLE\b.*outbox/iu.test(source)) {
					violations.push(`${file} defines a private alarm or outbox SQLite table`)
				}
			}
			if (
				file !== "Automation.do.ts" &&
				file !== "AutomationRun.do.ts" &&
				/\.setAlarm\s*\(/u.test(source)
			) {
				violations.push(`${file} calls storage.setAlarm directly instead of Sqlite/AlarmJobs.ts`)
			}
		}

		const executorSource = readFileSync(join(workflowDir, "AutomationRunExecutor.ts"), "utf8")
		expect(executorSource).toContain("sessionRunner.openSession")
		expect(executorSource).toContain("sessionRunner.sendUserMessage")
		expect(violations).toEqual([])
	})
})
