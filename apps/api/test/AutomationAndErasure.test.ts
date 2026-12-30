import {
	createAutomation,
	publishRevision,
	reconcileRevision,
	releaseUnsavedClaim,
	repairRevision,
	REVISION_JOB,
} from "../src/Workflow/PlatformDispatch.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { makeAlarmJobs } from "../src/Sqlite/AlarmJobs.ts"
import { makeAutomationRunObjectController } from "../src/Workflow/AutomationRun.do.ts"
import { reconcileArchive } from "../src/Workflow/AutomationArchive.ts"
import { readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { ProviderCredentialId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { applyMigrations, assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import {
	RECOVERY_STRIKE_WINDOW_MS,
	recordWindowedRecoveryStrike,
} from "../src/Sqlite/RecoveryStrikes.ts"
import {
	AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN_MIGRATIONS,
} from "../src/Workflow/AutomationMigrations.ts"
import {
	INTERNAL_STATS_CURSOR_KEY,
	parseAutomationStats,
} from "../src/Workflow/AutomationRunRecords.ts"
import { makeAutomationModelService } from "../src/Workflow/AutomationModel.ts"
import {
	ARCHIVE_JOB,
	makeAutomationRunStore,
	ADMISSION_KEPT_MS,
	makeAutomationStore,
} from "../src/Workflow/AutomationStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("AutomationDO and AutomationRunDO", () => {
	it("creates the same Automation run schema on first open and upgrade, preserving pending usage", () => {
		const fresh = makeTestDoSql()
		const legacy = makeTestDoSql()
		try {
			const initial = makeAutomationRunStore(fresh.sql)
			applyMigrations(legacy.sql, AUTOMATION_RUN_MIGRATIONS.slice(0, 7))
			legacy.sql.exec(
				"INSERT INTO run_model_requests(request_id,payload_json,cost_micro_usd,priced,queued_at) VALUES('req','{}',0,0,12)",
			)
			const upgraded = makeAutomationRunStore(legacy.sql)
			expect(upgraded.migrationReport.previousVersion).toBe(7)
			expect(upgraded.migrationReport.currentVersion).toBe(initial.migrationReport.currentVersion)
			const schema = "SELECT name,sql FROM sqlite_schema ORDER BY name"
			expect(fresh.db.prepare(schema).all()).toEqual(legacy.db.prepare(schema).all())
			expect(legacy.db.prepare("SELECT request_id,claim_id FROM run_model_requests").all()).toEqual(
				[{ request_id: "req", claim_id: null }],
			)
			expect(makeAutomationRunStore(fresh.sql).migrationReport.applied).toEqual([])
		} finally {
			fresh.close()
			legacy.close()
		}
	})
	it("retries a failed first Automation run open without a partial schema", () => {
		const { db, sql, close } = makeTestDoSql()
		try {
			expect(() =>
				makeAutomationRunStore({
					...sql,
					exec: (query, ...bindings) => {
						if (query.includes("CREATE TABLE IF NOT EXISTS run_batch_items")) {
							throw new Error("interrupted")
						}
						return sql.exec(query, ...bindings)
					},
				}),
			).toThrow("interrupted")
			expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'run_%'").all()).toEqual([])
			expect(makeAutomationRunStore(sql).migrationReport.previousVersion).toBe(0)
		} finally {
			close()
		}
	})
	it("reconciles the same platform admission after losing the response and reopening SQLite", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const target = () => makeAutomationStore(sql, () => 12_345)
			target().upsertConfig({
				automationId: "auto_receipt",
				tenantId: "ws_1",
				name: "Receipt",
				status: "active",
				graphJson: "{}",
				maxConcurrency: 1,
			})
			const request = {
				slotId: "$internal:platform_event:file.created:delivery:one",
				platformAttempt: "attempt_1",
			}
			target().admitRun({ runId: "busy" })
			expect(target().admitRun(request)).toMatchObject({ admitted: false, reason: "at_capacity" })
			expect(target().getPollingCursor(request.slotId)).toBeNull()
			target().releaseRun("busy", "completed")
			const committed = target().admitRun(request)
			expect(committed).toMatchObject({ admitted: true, runNumber: 1 })
			expect(target().admitRun(request)).toEqual(committed)
			expect(target().admitRun({ ...request, platformAttempt: "attempt_2" })).toEqual({
				admitted: false,
				reason: "duplicate",
				runId: "arun_auto_receipt_1",
				admittedAt: 12_345,
			})
			expect(target().getDetails().runs_count).toBe(1)
		} finally {
			close()
		}
	})

	it("persists schedule slots, polling cursors and admission caps", () => {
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
				scheduleCron: "0 9 * * *",
			})

			// Durable polling cursors outlive runs.
			expect(auto.getPollingCursor("github:issues")).toBeNull()
			auto.setPollingCursor("github:issues", "cursor_42")
			expect(auto.getPollingCursor("github:issues")).toBe("cursor_42")

			// Admission concurrency cap (max 2) + release.
			expect(auto.admitRun({ runId: "run_1", slotId: "slot_1" })).toEqual({
				admitted: true,
				activeCount: 1,
				runId: "run_1",
			})
			// A second start for the same slot, such as a repeated webhook delivery, names the first run.
			expect(auto.admitRun({ runId: "run_dup", slotId: "slot_1" })).toEqual({
				admitted: false,
				reason: "duplicate",
				runId: "run_1",
				admittedAt: 1_000_000,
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
				unchecked: [],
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

			// Dead inbound_bindings and session_reuse_bindings tables are dropped by migrations.
			const tables = new Set(
				Array.from(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'"), (row) =>
					String(row["name"]),
				),
			)
			expect(tables.has("inbound_bindings")).toBe(false)
			expect(tables.has("session_reuse_bindings")).toBe(false)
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

	it("keeps nothing a drive writes to an erased run, and arms no alarm for it", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			let armed: number | null = null
			const run = makeAutomationRunObjectController({
				sql,
				now: () => 1000,
				alarmPlatform: {
					setAlarm: (at) => {
						armed = at
					},
					deleteAlarm: () => {
						armed = null
					},
				},
				driver: { resumeAfterWait: () => Effect.void, drivePiece: () => Effect.void },
			})
			const begin = run.initRun({
				runId: "run_1",
				automationId: "auto_1",
				tenantId: "ws_1",
				triggerJson: "{}",
				graphJson: "{}",
			})
			await Effect.runPromise(begin)
			await Effect.runPromise(run.openForkBranch("wfbranch_1", "run_1/parallel/1"))
			expect(await Effect.runPromise(run.eraseWithBranches())).toEqual(["wfbranch_1"])
			await Effect.runPromise(
				Effect.gen(function* () {
					expect(yield* run.claimDispatch("write")).toBe(false)
					yield* run.recordStep({ nodeId: "a", status: "completed", inputJson: '"private"' })
					yield* run.patchDetails({ progress_json: '"private"', cancel_requested: false })
					yield* run.openWait({ waitId: "w", nodeId: "a", kind: "delay", deadlineAt: 2000 })
					yield* run.settleForkBranch("wfbranch_1", "completed", '"private"')
					yield* run.putBatchItem("a", 1, {
						index: 0,
						state: { type: "done", sessionId: "s", output: "private" },
					})
					yield* run.armDrive(0)
					yield* run.endRun({
						status: "completed",
						outputsJson: '"private"',
						error: null,
						positionJson: '"private"',
						settlement: { public_status: "succeeded" },
					})
				}),
			)
			for (const { name } of sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'")) {
				expect(JSON.stringify([...sql.exec(`SELECT * FROM "${String(name)}"`)])).not.toContain(
					"private",
				)
			}
			expect([...sql.exec("SELECT * FROM alarm_jobs")]).toEqual([])
			expect(armed).toBeNull()
			for (const start of [begin, run.openForkBranch("wfbranch_2", "run_1/parallel/1")]) {
				expect(Exit.isFailure(await Effect.runPromiseExit(start))).toBe(true)
			}
			expect(await Effect.runPromise(run.eraseWithBranches())).toEqual(["wfbranch_1"])
		} finally {
			close()
		}
	})

	it("removes what a deleted run held and keeps its history, also when it was only marked before", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeAutomationRunStore(sql, () => 1000)
			const error = { type: "http_unavailable", message: "private" }
			const steps = [
				{ node: "a", type: "http", exit: "out", output: "private", started_at: 1, finished_at: 2 },
				{ node: "b", type: "http", exit: "error", error, input_tokens: 7 },
			]
			store.initRun({
				runId: "run_1",
				automationId: "auto_1",
				tenantId: "ws_1",
				triggerJson: JSON.stringify({
					run: 1,
					trigger_type: "webhook",
					trigger_payload: "private",
					delivery: { source: "github", body: "private" },
				}),
				graphJson: "{}",
			})
			store.openForkBranch("wfbranch_1", "fork")
			store.settleForkBranch("wfbranch_1", "completed", '"private"')
			store.recordStep({
				nodeId: "a",
				status: "completed",
				inputJson: '"private"',
				outputJson: '"private"',
				error: "private",
			})
			store.openWait({ waitId: "w", nodeId: "a", kind: "signal" })
			store.resolveWait("w", '"private"')
			store.putBatchItem("a", 1, {
				index: 0,
				state: { type: "done", sessionId: "s", output: "private" },
			})
			store.patchDetails({
				delivery_body: "private",
				progress_json: JSON.stringify({
					steps,
					inherited_steps: steps,
					branch_steps: { wfbranch_1: steps },
				}),
			})
			store.finishRun({
				status: "failed",
				outputsJson: JSON.stringify({ public_status: "failed", result: "private", error }),
				error: "private",
				positionJson: JSON.stringify({
					active_wait: {
						wait_id: "w",
						node: "a",
						kind: "approval",
						message: "private",
						absent_references: ["trigger.body.private"],
						deadline_at: 1,
					},
					pending_join: {
						kind: "parallel",
						wait_id: "fork",
						fork_node_id: "fork",
						node: "fork",
						visit: 1,
						started_at: 1,
						timeout_round: 0,
						branches: [{ name: "left", kind: "reused", reused_output: "private" }],
					},
				}),
			})
			// as v0.0.9 left a run whose delivery was deleted
			sql.exec(
				"UPDATE run_details SET delivery_body = NULL, delivery_sealed = 1, delivery_erased = 1",
			)
			const held = () =>
				[...sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'")]
					.map(({ name }) => JSON.stringify([...sql.exec(`SELECT * FROM "${String(name)}"`)]))
					.join()
			expect(held()).toContain("private")

			const run = makeAutomationRunStore(sql, () => 1000)
			for (let attempt = 0; attempt < 2; attempt += 1) {
				expect(run.eraseContents()).toEqual(["wfbranch_1"])
				expect(held()).not.toContain("private")
			}
			expect(run.getRun()).toMatchObject({ status: "failed", finishedAt: 1000 })
			expect(JSON.parse(run.getDetails().progress_json)).toMatchObject({
				steps: [
					{ node: "a", exit: "out", started_at: 1, finished_at: 2 },
					{ node: "b", exit: "error", error: { type: "http_unavailable" }, input_tokens: 7 },
				],
			})
			run.patchDetails({ progress_json: JSON.stringify({ steps }) })
			run.putBatchItem("a", 1, {
				index: 1,
				state: { type: "done", sessionId: "s", output: "private" },
			})
			expect(held()).not.toContain("private")
		} finally {
			close()
		}
	})

	it("counts each ended run once, from a store of the release before too", () => {
		const { sql, close } = makeTestDoSql()
		const automationId = "auto_counted"
		const ended = { public_status: "started", usage: { steps: 2, tool_calls: 1 } } as const
		const stats = (auto: ReturnType<typeof makeAutomationStore>) =>
			parseAutomationStats(auto.getPollingCursor(INTERNAL_STATS_CURSOR_KEY))
		try {
			// v0.0.9 has the first seven migrations
			applyMigrations(sql, AUTOMATION_MIGRATIONS.slice(0, 7))
			sql.exec(
				"INSERT INTO admission_runs (run_id, slot_id, status, admitted_at, finished_at) VALUES ('finished', NULL, 'completed', 1, 2), ('running', NULL, 'running', 1, NULL), ('unstarted', NULL, 'unstarted', 1, 2)",
			)
			sql.exec(
				"INSERT INTO polling_cursors (cursor_key, cursor_value, updated_at) VALUES (?, ?, 1)",
				INTERNAL_STATS_CURSOR_KEY,
				JSON.stringify({
					last_run_at: 1,
					started_count: 4,
					skipped_count: 1,
					delivery_erasure_revision: 3,
					workflow_usage: { metered_runs: 5, steps: 9, tool_calls: 2 },
				}),
			)
			const auto = makeAutomationStore(sql, () => 1000)
			auto.upsertConfig({
				automationId,
				tenantId: "ws_1",
				name: "Counted",
				status: "active",
				graphJson: "{}",
				maxConcurrency: 3,
			})
			for (const run of ["finished", "never admitted"]) {
				auto.countRun(run, ended)
			}
			expect(stats(auto)).toEqual({
				last_run_at: 1,
				started_count: 4,
				skipped_count: 1,
				workflow_usage: { metered_runs: 5, steps: 9, tool_calls: 2 },
			})
			auto.countRun("running", ended)
			auto.countRun("running", ended)
			auto.admitRun({ runId: "unstarted" })
			auto.countRun("unstarted", { ...ended, public_status: "skipped" })
			expect(stats(auto)).toEqual({
				last_run_at: 1000,
				started_count: 5,
				skipped_count: 2,
				workflow_usage: { metered_runs: 7, steps: 13, tool_calls: 4 },
			})
		} finally {
			close()
		}
	})

	it("holds no more rows of runs that never end than runs may be active at once", () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1_700_000_000_000
		try {
			const auto = makeAutomationStore(sql, () => clock)
			auto.upsertConfig({
				automationId: "auto_stuck",
				tenantId: "ws_1",
				name: "Stuck",
				status: "active",
				graphJson: "{}",
				maxConcurrency: 2,
			})
			const rows = () => Array.from(sql.exec("SELECT run_id FROM admission_runs")).length
			auto.admitRun({ runId: "lost_1" })
			auto.admitRun({ runId: "lost_2" })
			clock += ADMISSION_KEPT_MS
			expect(auto.admitRun({ runId: "next" })).toMatchObject({
				admitted: false,
				unchecked: ["lost_1", "lost_2"],
			})
			expect(rows()).toBe(2)
			auto.releaseRun("lost_1", "unstarted")
			auto.releaseRun("lost_2", "failed")
			clock += ADMISSION_KEPT_MS + 1
			expect(auto.admitRun({ runId: "next" })).toMatchObject({ admitted: true })
			expect(rows()).toBe(1)
		} finally {
			close()
		}
	})

	it("forgets a finished run's slot after its window, and never a running one", () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1_700_000_000_000
		try {
			const auto = makeAutomationStore(sql, () => clock)
			auto.upsertConfig({
				automationId: "auto_1",
				tenantId: "ws_1",
				name: "Minutely",
				status: "active",
				graphJson: "{}",
				maxConcurrency: 3,
			})
			const slots = () =>
				Array.from(sql.exec("SELECT slot_id FROM admission_runs ORDER BY slot_id"), (row) =>
					String(row["slot_id"]),
				)
			auto.admitRun({ runId: "running", slotId: "a" })
			auto.admitRun({ runId: "done", slotId: "b", platformAttempt: "attempt" })
			clock += 5
			auto.releaseRun("done", "completed")
			clock += ADMISSION_KEPT_MS
			auto.admitRun({ runId: "last_in_window", slotId: "c" })
			expect(slots()).toEqual(["a", "b", "c"])
			clock += 1
			auto.admitRun({ runId: "next", slotId: "d" })
			expect(slots()).toEqual(["a", "c", "d"])
			expect(auto.getPollingCursor("b")).toBeNull()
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

	it("returns what the provider billed for a model call, also when its reply is refused", async () => {
		const workspaceId = Schema.decodeSync(WorkspaceId)("ws_default")
		const credentialId = Schema.decodeSync(ProviderCredentialId)(
			"pcrd_00000000000000000000000000000001",
		)
		const dispatch = (
			text: string,
			listed_price?: { readonly input: number; readonly output: number },
			output_schema?: Schema.JsonObject,
			status = 200,
		) =>
			Effect.runPromiseExit(
				makeAutomationModelService({
					dispatch: () =>
						Effect.succeed({
							status,
							text,
							...(listed_price === undefined ? {} : { listed_price }),
						}),
				}).complete({
					workspace_id: workspaceId,
					request: {
						model: "openai/gpt-4.1-mini",
						provider_credential_id: credentialId,
						prompt: "Summarize status",
						...(output_schema === undefined ? {} : { output_schema }),
					},
				}),
			)
		const complete = (
			reply: { readonly content: string; readonly finish: string },
			usage: Schema.JsonObject,
			listed_price?: { readonly input: number; readonly output: number },
		) =>
			dispatch(
				JSON.stringify({
					choices: [{ finish_reason: reply.finish, message: { content: reply.content } }],
					usage,
				}),
				listed_price,
			)
		const refusal = (result: Awaited<ReturnType<typeof dispatch>>) =>
			Exit.isFailure(result)
				? Option.getOrUndefined(Cause.findErrorOption(result.cause))
				: undefined
		for (const [status, says] of [
			[400, "Check the model, prompt and output schema of the step."],
			[401, "Check the credential."],
			[402, "Check the credit or billing of the provider account."],
			[403, "Check the credential."],
			[404, "Check the model of the step."],
			[422, "Check the model, prompt and output schema of the step."],
			[429, "Try again later."],
			[503, "Try again later. If it keeps failing, check the credential of this step."],
		] as const) {
			const refused = refusal(await dispatch("sk-secret", undefined, undefined, status))
			expect(refused?.error_type).toBe("workflow_model_unavailable")
			expect(refused?.message).toContain(`(HTTP ${status})`)
			expect(refused?.message).toContain(says)
			expect(refused?.message).not.toContain("sk-secret")
		}
		const usage = { prompt_tokens: 10, completion_tokens: 4, cost: 0.002, is_byok: false }
		const billed = { input_tokens: 10, output_tokens: 4, cost_micro_usd: 2000 }
		const valid = { finish_reason: "stop", message: { content: "ok" } }
		for (const choices of [
			[{ finish_reason: "stop", message: { content: "" } }],
			[{ finish_reason: "stop", message: {} }],
			null,
			[{ finish_reason: "error", error: { message: "Failed" } }],
			[valid, {}],
		]) {
			expect(refusal(await dispatch(JSON.stringify({ choices, usage })))).toMatchObject({
				error_type: "workflow_model_incomplete",
				usage: billed,
			})
		}
		expect(refusal(await dispatch("{"))).toMatchObject({
			error_type: "workflow_model_incomplete",
			usage: {},
		})
		expect(
			refusal(
				await dispatch(JSON.stringify({ choices: [valid], usage }), undefined, {
					type: "object",
					properties: {},
					required: [],
					additionalProperties: false,
				}),
			),
		).toMatchObject({ error_type: "workflow_model_output_invalid", usage: billed })
		const answered = { content: "All green", finish: "stop" }
		expect(
			await complete(answered, {
				...usage,
				is_byok: true,
				cost: 0.000001,
				cost_details: { upstream_inference_cost: 0.00002 },
			}),
		).toEqual(Exit.succeed({ output: "All green", ...billed, cost_micro_usd: 21 }))
		expect(
			await complete(answered, {
				prompt_tokens: 10,
				completion_tokens: 4,
				cost: 1.23e-5,
				is_byok: false,
			}),
		).toEqual(
			Exit.succeed({ output: "All green", input_tokens: 10, output_tokens: 4, cost_micro_usd: 13 }),
		)
		expect(
			await complete(answered, {
				prompt_tokens: 10,
				completion_tokens: 4,
				cost: 0,
				is_byok: false,
			}),
		).toEqual(
			Exit.succeed({ output: "All green", input_tokens: 10, output_tokens: 4, cost_micro_usd: 0 }),
		)
		expect(await complete(answered, { prompt_tokens: 10, completion_tokens: 4 })).toEqual(
			Exit.succeed({ output: "All green", input_tokens: 10, output_tokens: 4 }),
		)
		// A reply that states no cost is priced from the model's listed price per million tokens.
		for (const [input, cost] of [
			[0.4, 72],
			[0.4000000000000001, 73],
		] as const) {
			expect(
				await complete(
					answered,
					{ prompt_tokens: 16, completion_tokens: 41 },
					{ input, output: 1.6 },
				),
			).toEqual(
				Exit.succeed({
					output: "All green",
					input_tokens: 16,
					output_tokens: 41,
					cost_micro_usd: cost,
				}),
			)
		}
		const listed = { input: 0.15, output: 0.5 }
		expect(await complete(answered, { prompt_tokens: 10, completion_tokens: 4 }, listed)).toEqual(
			Exit.succeed({ output: "All green", input_tokens: 10, output_tokens: 4, cost_micro_usd: 4 }),
		)
		expect(
			await complete(
				answered,
				{ prompt_tokens: 10, completion_tokens: 4, cost: 1.23e-5, is_byok: false },
				listed,
			),
		).toEqual(
			Exit.succeed({ output: "All green", input_tokens: 10, output_tokens: 4, cost_micro_usd: 13 }),
		)
		expect(await complete(answered, { completion_tokens: 4 }, listed)).toEqual(
			Exit.succeed({ output: "All green", output_tokens: 4 }),
		)
		const cut = await complete(
			{ content: "All", finish: "length" },
			{ prompt_tokens: 10, completion_tokens: 2048, cost: 0.002, is_byok: false },
		)
		expect(Exit.isFailure(cut) ? Cause.findErrorOption(cut.cause) : undefined).toEqual(
			Option.some(
				expect.objectContaining({
					error_type: "workflow_model_incomplete",
					usage: { input_tokens: 10, output_tokens: 2048, cost_micro_usd: 2000 },
				}),
			),
		)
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

		const sessionSource = readFileSync(join(workflowDir, "AutomationRunAgentSession.ts"), "utf8")
		expect(sessionSource).toMatch(/sessionRunner\s*\.openSession\(/u)
		expect(sessionSource).toMatch(/sessionRunner\s*\.sendInitialMessages\(/u)
		expect(violations).toEqual([])
	})
})

it.each(["active", "archived"] as const)(
	"repairs a partial %s archive and replays its Tenant update after restart",
	async (status) => {
		const { sql, close } = makeTestDoSql()
		const tenants = makeTenantClientMemory()
		try {
			const store = makeAutomationStore(sql, () => 500)
			const workspaceId = "ws_owner"
			const parentSessionId = "sesn_owner"
			store.upsertConfig({
				automationId: "auto_owned",
				name: "Owned",
				tenantId: workspaceId,
				graphJson: "{}",
				status,
			})
			store.patchDetails({
				revision: 3,
				parent_session_id: parentSessionId,
				archived_at: status === "active" ? 200 : null,
			})
			const jobs = makeAlarmJobs(sql, { setAlarm: () => {} })
			expect(store.archive({ workspaceId: "other" }).kind).toBe("not_found")
			expect(store.archive({ workspaceId, parentSessionId: "other" }).kind).toBe("not_found")
			expect(store.archive({ workspaceId, expectedRevision: 2 })).toEqual({
				kind: "conflict",
				revision: 3,
			})
			expect(jobs.list()).toEqual([])
			const result = store.archive({ workspaceId, parentSessionId, expectedRevision: 3 })
			expect(result).toMatchObject({
				kind: "archived",
				changed: status === "active",
				details: { archived_at: status === "active" ? 200 : 500 },
			})
			const version = store.getConfig()?.version
			expect(store.archive({ workspaceId })).toMatchObject({ changed: false, config: { version } })
			expect(store.admitRun({ runId: "late" }).admitted).toBe(false)
			const failure = await jobs.runDue(500, {
				[ARCHIVE_JOB]: () => {
					throw new Error("Tenant unavailable")
				},
			})
			expect(failure.retried).toBe(1)
			const restarted = makeAutomationStore(sql)
			const recovered = makeAlarmJobs(sql, { setAlarm: () => {} })
			expect(
				(
					await recovered.runDue(6000, {
						[ARCHIVE_JOB]: () => Effect.runPromise(reconcileArchive(restarted, tenants.service)),
					})
				).succeeded,
			).toBe(1)
			expect(recovered.list()).toEqual([])
			const rows = await Effect.runPromise(
				tenants.service.forTenant(workspaceId).pageListingRows(
					{
						kind: "automation",
						workspace_id: workspaceId,
						session_id: parentSessionId,
						order: "asc",
						include_archived: true,
						agent_id: null,
					},
					undefined,
					10,
				),
			)
			expect(rows).toMatchObject([{ id: "auto_owned" }])
			expect(
				await Effect.runPromise(
					tenants.service
						.forTenant(workspaceId)
						.getListingRow("automation", "auto_owned", workspaceId),
				),
			).toBeNull()
		} finally {
			tenants.close()
			close()
		}
	},
)

it("rolls back a partial publication and repairs Agent references from the committed revision after restart", async () => {
	const { sql, close } = makeTestDoSql()
	const tenants = makeTenantClientMemory()
	try {
		const workspace = "ws_revisions"
		const owner = tenants.storeFor(workspace)
		const id = "auto_edit"
		const target = () => makeAutomationStore(sql)
		const jobs = () => makeAlarmJobs(sql, { setAlarm: () => {} })
		const store = target()
		store.upsertConfig({
			automationId: id,
			tenantId: workspace,
			name: "Old",
			status: "paused",
			graphJson: "",
		})
		for (const agent of ["agnt_old", "agnt_new"]) {
			owner.createAgentV2({
				id: agent,
				harness: "pi",
				replies_only: false,
				model_id: "anthropic/claude-sonnet-4-5",
				provider_credential_id: "",
				model_effort: "",
				has_system: true,
				has_description: false,
				description: "",
				mcp_servers: "[]",
				tools: "[]",
				skills: "[]",
				skill_history: "[]",
				subagents: "[]",
				metadata_json: "{}",
				workspace_id: workspace,
				version_id: agent + "1",
				name: agent,
				system: "v1",
			})
		}
		store.patchDetails({ agent_id: "agnt_old", runs_count: 7 })
		await Effect.runPromise(reconcileRevision(store, tenants.service))
		const expected = store.saveDraft(1, "original")
		const change = {
			workspace,
			revision: 1,
			scheduleCron: null,
			allowArchived: false,
			draft: { expected, next: "consumed" },
			definition: {
				name: "New",
				agent_id: "agnt_new",
				agent_version: 1,
				environment_id: "",
				text: "",
				description: null,
				schedule_json: null,
				polling_json: null,
				platform_config_json: null,
				session_inputs_json: "{}",
				graph_json: "",
			},
		}
		sql.exec(
			"CREATE TRIGGER reject_history BEFORE INSERT ON automation_versions BEGIN SELECT RAISE(ABORT,'history failure'); END",
		)
		expect(() => store.publishRevision(change)).toThrow("history failure")
		sql.exec("DROP TRIGGER reject_history")
		const reopened = target()
		expect(reopened.getVersion(2)).toBeNull()
		expect(reopened.getConfig()?.name).toBe("Old")
		expect(reopened.getDetails()).toMatchObject({
			agent_id: "agnt_old",
			revision: 1,
			runs_count: 7,
		})
		expect(reopened.getDraft()).toEqual(expected)
		const broken = {
			...tenants.service,
			forTenant: (workspaceId: string) => {
				const stub = tenants.service.forTenant(workspaceId)
				return { ...stub, recordListingRows: () => Effect.die(new Error("Tenant offline")) }
			},
		}
		const result = await Effect.runPromiseExit(publishRevision(reopened, broken, change, jobs()))
		expect(Exit.isFailure(result)).toBe(true)
		const committed = target()
		expect(committed.getDetails()).toMatchObject({
			revision: 2,
			runs_count: 7,
			agent_id: "agnt_new",
		})
		expect(committed.getConfig()).toMatchObject({ name: "New", status: "paused" })
		expect(committed.getDraft()?.definition_json).toBe("consumed")
		expect(committed.publishRevision(change)).toEqual({ kind: "conflict", revision: 2 })
		expect(committed.getVersion(2)?.name).toBe("New")
		const archive = (agent: string) =>
			owner.archiveAgentV2({ id: agent, expected_version: 1 }).status
		expect(archive("agnt_new")).toBe("in_use")
		expect(archive("agnt_old")).toBe("in_use")
		const pending = jobs().list()[0]
		if (!pending) {
			throw new Error("missing recovery job")
		}
		expect(
			await jobs().runDue(pending.dueAt, {
				[REVISION_JOB]: () =>
					Effect.runPromise(Effect.asVoid(reconcileRevision(committed, tenants.service))),
			}),
		).toMatchObject({ succeeded: 1 })
		expect(archive("agnt_new")).toBe("in_use")
		expect(owner.archiveAgentV2({ id: "agnt_new" }).status).toBe("in_use")
		expect(archive("agnt_old")).toBe("ok")
	} finally {
		tenants.close()
		close()
	}
})

const CLAIMED_AGENT = "agnt_claimed"
const claimedAgent = (workspace: string) => ({
	id: CLAIMED_AGENT,
	harness: "pi",
	replies_only: false,
	model_id: "anthropic/claude-sonnet-4-5",
	provider_credential_id: "",
	model_effort: "",
	has_system: true,
	has_description: false,
	description: "",
	mcp_servers: "[]",
	tools: "[]",
	skills: "[]",
	skill_history: "[]",
	subagents: "[]",
	metadata_json: "{}",
	workspace_id: workspace,
	version_id: "agver_claimed",
	name: "Claimed",
	system: "v1",
})
const creation = (automationId: string, workspace: string, environment_id: string) => ({
	automationId,
	workspace,
	parentSessionId: null,
	scheduleCron: null,
	metadata: "{}",
	marks: {},
	definition: {
		name: "Claims",
		agent_id: CLAIMED_AGENT,
		agent_version: 1,
		environment_id,
		text: "",
		description: null,
		schedule_json: null,
		polling_json: null,
		platform_config_json: null,
		session_inputs_json: "{}",
		graph_json: "",
	},
})

it("gives the references of a create back when it was cut before the automation was written", async () => {
	const { sql, close } = makeTestDoSql()
	const tenants = makeTenantClientMemory()
	try {
		const workspace = "ws_cut_create"
		const owner = tenants.storeFor(workspace)
		owner.createAgentV2(claimedAgent(workspace))
		const jobs = makeAlarmJobs(sql, { setAlarm: () => {} })
		const store = makeAutomationStore(sql)
		const cut = {
			...tenants.service,
			directory: {
				...tenants.service.directory,
				registerAutomationDirectory: () => Effect.die(new Error("Directory offline")),
			},
		}
		const parentSessionId = "sess_cut"
		const reserve = (automation_id: string) =>
			owner.claimAutomationResourceRefs({
				workspace_id: workspace,
				automation_id,
				agent_ids: [],
				environment_ids: [],
				creating: { parent_session_id: parentSessionId },
			})
		expect(reserve("auto_a").status).toBe("ok")
		expect(reserve("auto_b").status).toBe("ok")
		const create = createAutomation(
			store,
			cut,
			{ ...creation("auto_never_written", workspace, ""), parentSessionId },
			jobs,
		)
		expect(Exit.isFailure(await Effect.runPromiseExit(create))).toBe(true)
		expect(store.getConfig()).toBeNull()
		const archive = () => owner.archiveAgentV2({ id: CLAIMED_AGENT, expected_version: 1 }).status
		expect(archive()).toBe("in_use")
		expect(reserve("auto_a").status).toBe("ok")
		expect(reserve("auto_c")).toEqual({ status: "at_capacity", scope: "session", limit: 3 })
		const pending = jobs.list()[0]
		if (pending === undefined) {
			throw new Error("missing repair job")
		}
		await jobs.runDue(pending.dueAt, {
			[REVISION_JOB]: (job) => Effect.runPromise(repairRevision(store, tenants.service, job)),
		})
		expect(jobs.list()).toEqual([])
		expect(reserve("auto_c").status).toBe("ok")
		expect(archive()).toBe("ok")
	} finally {
		tenants.close()
		close()
	}
})

it("ends a pending repair of an automation whose environment is already deleted", async () => {
	const { sql, close } = makeTestDoSql()
	const tenants = makeTenantClientMemory()
	try {
		const workspace = "ws_deleted_environment"
		const environment = "env_deleted"
		const id = "auto_older"
		const owner = tenants.storeFor(workspace)
		owner.createAgentV2(claimedAgent(workspace))
		owner.createEnvironmentV2({
			id: environment,
			workspace_id: workspace,
			name: "Deleted",
			description: null,
			config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
			metadata_json: "{}",
		})
		const jobs = makeAlarmJobs(sql, { setAlarm: () => {} })
		const store = makeAutomationStore(sql)
		await Effect.runPromise(
			createAutomation(store, tenants.service, creation(id, workspace, environment), jobs),
		)
		owner.clearAutomationResourceRefs(id)
		expect(owner.deleteEnvironmentV2(environment)?.status).toBe("deleted")

		await jobs.schedule({ jobId: REVISION_JOB, kind: REVISION_JOB, dueAt: 1, policy: "retry" })
		await jobs.runDue(1, {
			[REVISION_JOB]: (job) => Effect.runPromise(repairRevision(store, tenants.service, job)),
		})
		expect(jobs.list()).toEqual([])
	} finally {
		tenants.close()
		close()
	}
})

it("refuses an archive or a delete that arrives between a create's claim and its listing", async () => {
	const { sql, close } = makeTestDoSql()
	const tenants = makeTenantClientMemory()
	try {
		const workspace = "ws_claimed"
		const environment = "env_claimed"
		const owner = tenants.storeFor(workspace)
		owner.createAgentV2(claimedAgent(workspace))
		owner.createEnvironmentV2({
			id: environment,
			workspace_id: workspace,
			name: "Claimed",
			description: null,
			config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
			metadata_json: "{}",
		})
		const attempt = () => [
			owner.archiveAgentV2({ id: CLAIMED_AGENT }).status,
			owner.archiveEnvironmentV2({ id: environment }).status,
			owner.deleteEnvironmentV2(environment)?.status,
		]
		const refused = ["in_use", "in_use", "in_use"]
		const beforeListing: Array<ReturnType<typeof attempt>> = []
		const service = {
			...tenants.service,
			forTenant: (id: string) => {
				const tenant = tenants.service.forTenant(id)
				return {
					...tenant,
					recordListingRows: (...input: Parameters<typeof tenant.recordListingRows>) =>
						Effect.suspend(() => {
							beforeListing.push(attempt())
							return tenant.recordListingRows(...input)
						}),
				}
			},
		}
		const created = await Effect.runPromise(
			createAutomation(
				makeAutomationStore(sql),
				service,
				creation("auto_claims", workspace, environment),
			),
		)
		expect(created.kind).toBe("created")
		expect(beforeListing).toEqual([refused])
		expect(attempt()).toEqual(refused)
	} finally {
		tenants.close()
		close()
	}
})

it("erases an automation cut before it was listed, once its workspace is being erased", async () => {
	const { sql, close } = makeTestDoSql()
	const tenants = makeTenantClientMemory()
	try {
		const workspace = "ws_erased"
		const id = "auto_cut_create"
		const jobs = makeAlarmJobs(sql, { setAlarm: () => {} })
		const store = makeAutomationStore(sql)
		const offline = {
			...tenants.service,
			forTenant: (workspaceId: string) => ({
				...tenants.service.forTenant(workspaceId),
				recordListingRows: () => Effect.die(new Error("Tenant offline")),
			}),
		}
		const create = createAutomation(
			store,
			offline,
			{
				automationId: id,
				workspace,
				parentSessionId: null,
				scheduleCron: null,
				metadata: "{}",
				marks: {},
				definition: {
					name: "Cut",
					agent_id: "",
					agent_version: 0,
					environment_id: "",
					text: "",
					description: null,
					schedule_json: null,
					polling_json: null,
					platform_config_json: null,
					session_inputs_json: "{}",
					graph_json: "",
				},
			},
			jobs,
		)
		expect(Exit.isFailure(await Effect.runPromiseExit(create))).toBe(true)
		expect(store.getConfig()?.name).toBe("Cut")
		tenants.storeFor(workspace).beginRecordErasure(workspace)
		const pending = jobs.list()[0]
		if (pending === undefined) {
			throw new Error("missing repair job")
		}
		await jobs.runDue(pending.dueAt, {
			[REVISION_JOB]: () =>
				Effect.runPromise(Effect.asVoid(reconcileRevision(store, tenants.service))),
		})
		expect(store.getConfig()).toBeNull()
		expect(jobs.list()).toEqual([])
		expect(
			await Effect.runPromise(tenants.service.directory.lookupAutomationWorkspace(id)),
		).toBeNull()
	} finally {
		tenants.close()
		close()
	}
})

it.each(["finished", "cut"] as const)(
	"gives a claim back only after the create in progress has %s",
	async (outcome) => {
		const { sql, close } = makeTestDoSql()
		const tenants = makeTenantClientMemory()
		try {
			const workspace = "ws_in_progress"
			const automation_id = "auto_in_progress"
			const owner = tenants.storeFor(workspace)
			owner.createAgentV2(claimedAgent(workspace))
			const store = makeAutomationStore(sql)
			const claimed = Promise.withResolvers<void>()
			const proceed = Promise.withResolvers<void>()
			const { directory } = tenants.service
			const held = {
				...tenants.service,
				directory: {
					...directory,
					registerAutomationDirectory: (id: string, workspaceId: string) =>
						Effect.promise(() => {
							claimed.resolve()
							return proceed.promise
						}).pipe(
							Effect.andThen(
								outcome === "cut"
									? Effect.die(new Error("Directory offline"))
									: directory.registerAutomationDirectory(id, workspaceId),
							),
						),
				},
			}
			const create = Effect.runPromiseExit(
				createAutomation(store, held, creation(automation_id, workspace, "")),
			)
			await claimed.promise
			let answered = false
			const release = Effect.runPromise(
				releaseUnsavedClaim(store, tenants.service, { automation_id, workspace_id: workspace }),
			).then((released) => {
				answered = true
				return released
			})
			await Effect.runPromise(Effect.sleep("20 millis"))
			const archive = () => owner.archiveAgentV2({ id: CLAIMED_AGENT }).status
			expect([answered, archive()]).toEqual([false, "in_use"])
			proceed.resolve()
			expect(Exit.isSuccess(await create)).toBe(outcome === "finished")
			expect(await release).toBe(outcome === "cut")
			expect(archive()).toBe(outcome === "cut" ? "ok" : "in_use")
		} finally {
			tenants.close()
			close()
		}
	},
)
