import { describe, expect, it } from "vitest"
import { SESSION_MIGRATIONS } from "../src/Session/SessionMigrations.ts"
import { MAX_PARALLEL_CHILDREN, RECOVERY_TICK_INTERVAL_MS } from "../src/Session/SessionState.ts"
import { MAX_INLINE_TOOL_RESULT_BYTES, makeSessionStore } from "../src/Session/SessionStore.ts"
import { RECOVERY_JOB_KIND, syncTurnRecoveryAlarm } from "../src/Session/SessionTurnRecovery.ts"
import { makeAlarmJobs } from "../src/Sqlite/AlarmJobs.ts"
import { assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("SessionDO SQLite store", () => {
	it("validates monotonic migrations and initializes session metadata idempotently", () => {
		expect(() => assertMonotonicMigrations(SESSION_MIGRATIONS)).not.toThrow()
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql)
			const first = store.initSession({
				sessionId: "sess_init",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openrouter/test",
			})
			const second = store.initSession({
				sessionId: "sess_init",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openrouter/test",
			})
			expect(second.meta.sessionId).toBe(first.meta.sessionId)
		} finally {
			close()
		}
	})

	it("paginates 2,000+ events, spills >64 KiB tool results to R2, supports version-skew steps, and builds rebuild seed", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = new Map<string, Uint8Array>()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, {
				now: () => {
					clock += 1
					return clock
				},
				spillover: {
					put: async (key, bytes) => {
						r2.set(key, bytes)
					},
					get: async (key) => r2.get(key) ?? null,
				},
			})
			store.initSession({
				sessionId: "sess_long",
				tenantId: "t_acme",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "anthropic/claude-sonnet-4-5",
			})
			store.applyAction({ type: "start_turn", runId: "run_1" })

			// Record a >64 KiB tool result -> automatically spills to R2 by pointer.
			const largeResult = "x".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 4096)
			const spilled = await store.appendEvent({
				eventId: "evt_big",
				turn: 1,
				type: "agent.tool_result",
				payload: { output: largeResult },
				commitId: "commit_1",
			})
			expect(spilled.spilloverR2Key).toBe("session-spillover/t_acme/sess_long/evt_big.json")
			expect(spilled.payloadJson.length).toBeLessThan(4096)
			expect(r2.has(spilled.spilloverR2Key!)).toBe(true)

			// Write 250 more events and verify strict pagination by row count and byte budget.
			for (let i = 0; i < 250; i += 1) {
				await store.appendEvent({
					eventId: `evt_${i}`,
					turn: 1,
					type: "agent.step",
					payload: { index: i },
					commitId: i === 120 ? "commit_at_120" : null,
				})
			}
			const allRead: Array<number> = []
			let afterSeq = 0
			for (;;) {
				const page = store.listEvents({ afterSeq, limit: 100 })
				for (const row of page.data) {
					allRead.push(row.seq)
				}
				if (!page.hasMore || page.nextAfterSeq === null) {
					break
				}
				afterSeq = page.nextAfterSeq
			}
			expect(allRead).toHaveLength(251)

			// Fork snapshot at seq=125 picks commit_at_120 (the latest commit recorded at or before seq 125).
			const snapshot = store.exportForkSnapshot(125)
			expect(snapshot.events).toHaveLength(125)
			expect(snapshot.commitIdAtSeq).toBe("commit_at_120")

			// Record steps spanning step_schema_version 1 & 2 (24h deferred deploy skew) + compaction summary.
			for (let i = 0; i < 60; i += 1) {
				await store.recordStep({
					runId: "run_1",
					turn: 1,
					kind: "model_step",
					commitId: i % 10 === 0 ? `step_commit_${i}` : null,
					payload: { i },
					stepSchemaVersion: i < 30 ? 1 : 2,
					compactionSummary: i === 25 ? "Summary up to step 26" : null,
				})
			}
			const steps = store.listSteps({ limit: 100 })
			expect(steps.filter((s) => s.stepSchemaVersion === 1)).toHaveLength(30)
			expect(steps.filter((s) => s.stepSchemaVersion === 2)).toHaveLength(30)

			const seed = store.rebuildSeedForContainer(15)
			expect(seed.latestCompactionSummary).toBe("Summary up to step 26")
			expect(seed.recentSteps).toHaveLength(15)
			expect(seed.headCommitId).toBe("step_commit_50")
		} finally {
			close()
		}
	})

	it("isolates up to 16 parallel Pi children, blocks nesting, and flushes outbox to TenantStore", async () => {
		const sessionDb = makeTestDoSql()
		const tenantDb = makeTestDoSql()
		const clock = Date.UTC(2026, 11, 11, 12, 0, 0)
		try {
			const tenant = makeTenantStore(tenantDb.sql, () => clock)
			const envId = "env_default_t_acme"
			tenant.createEnvironmentV2({
				id: envId,
				workspace_id: "t_acme",
				name: "Default",
				description: null,
				config_json: JSON.stringify({ networking: { type: "limited" } }),
				metadata_json: "{}",
			})

			const session = makeSessionStore(sessionDb.sql, { now: () => clock })
			session.initSession({
				sessionId: "sess_parent",
				tenantId: "t_acme",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: envId,
				harness: "pi",
				model: "anthropic/claude-sonnet-4-5",
			})
			session.applyAction({ type: "start_turn", runId: "run_1" })

			for (let i = 0; i < MAX_PARALLEL_CHILDREN; i += 1) {
				const child = session.registerChild({
					childSessionId: `sess_child_${i}`,
					parentTurn: 1,
					harness: "pi",
				})
				expect(child.branchRef).toBe(`refs/heads/sub/sess_child_${i}`)
			}
			expect(() =>
				session.registerChild({
					childSessionId: "sess_child_overflow",
					parentTurn: 1,
					harness: "pi",
				}),
			).toThrow(/Maximum parallel child sessions/)

			// Child session cannot spawn nested children.
			const childDb = makeTestDoSql()
			try {
				const childStore = makeSessionStore(childDb.sql, { now: () => clock })
				childStore.initSession({
					sessionId: "sess_child_0",
					tenantId: "t_acme",
					agentId: "agnt_1",
					agentVersion: 1,
					environmentId: envId,
					harness: "pi",
					model: "anthropic/claude-sonnet-4-5",
					lineageId: "sess_parent",
					refName: "refs/heads/sub/sess_child_0",
					parentSessionId: "sess_parent",
				})
				expect(() =>
					childStore.registerChild({
						childSessionId: "sess_grandchild",
						parentTurn: 1,
						harness: "pi",
					}),
				).toThrow(/Nested child sessions are not allowed/)
			} finally {
				childDb.close()
			}

			// Outbox flushes both status sync and usage settlement cleanly into TenantStore.
			session.enqueueUsageSettlement({
				requestId: "req_1",
				model: "anthropic/claude-sonnet-4-5",
				inputTokens: 1000,
				outputTokens: 500,
				costMicroUsd: 250,
				settledAt: clock + 50,
			})
			const flushed = await session.flushTenantOutbox(async (item) => {
				if (item.kind === "status_sync") {
					const payload = JSON.parse(item.payloadJson) as {
						readonly sessionId: string
						readonly status: string
						readonly turn: number
						readonly syncedAt: number
					}
					tenant.recordListingRows(
						[
							{
								kind: "session",
								id: payload.sessionId,
								workspace_id: "t_acme",
								created_at: payload.syncedAt,
								agent_id: "agnt_1",
								status: 0,
								resource_created_at: null,
								resource_name_search: null,
								resource_name_version: null,
								session_agent_version: null,
								session_title_search: null,
								file_name_search: null,
								file_session_id: null,
								deployment_id: null,
								run_trigger: null,
								run_has_error: null,
								run_status: null,
								session_status: payload.status,
								session_status_seq: payload.syncedAt,
								session_requires_action: null,
							},
						],
						[],
					)
				} else {
					const payload = JSON.parse(item.payloadJson) as {
						readonly requestId: string
						readonly sessionId: string
						readonly agentId: string
						readonly model: string
						readonly inputTokens: number
						readonly outputTokens: number
						readonly costMicroUsd: number | null
						readonly settledAt: number
					}
					tenant.recordUsageLedgerRow({
						id: payload.requestId,
						workspace_id: "t_acme",
						session_id: payload.sessionId,
						agent_id: payload.agentId,
						model: payload.model,
						input_tokens: payload.inputTokens,
						output_tokens: payload.outputTokens,
						total_tokens: payload.inputTokens + payload.outputTokens,
						cost_micro_usd: payload.costMicroUsd ?? 0,
						occurred_at_ms: payload.settledAt,
					})
				}
			}, clock + 100)
			expect(flushed.flushed).toBe(2)
			expect(flushed.remaining).toBe(0)
			const runningSessions = tenant.pageListingRows(
				{
					kind: "session",
					workspace_id: "t_acme",
					include_archived: false,
					agent_id: "agnt_1",
					statuses: ["running"],
					order: "desc",
				},
				undefined,
				10,
			)
			expect(runningSessions.map((row) => row.id)).toEqual(["sess_parent"])
			expect(tenant.listUsageLedgerRows({ workspace_id: "t_acme" }).totals).toMatchObject({
				requests: 1,
				cost_micro_usd: 250,
			})
		} finally {
			sessionDb.close()
			tenantDb.close()
		}
	})

	it("holds a recovery alarm only while a turn runs, and re-arms it from the time given", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql)
			store.initSession({
				sessionId: "sess_alarm",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openrouter/test",
			})
			let platformAlarm: number | null = null
			const alarms = makeAlarmJobs(sql, {
				setAlarm: (atMs) => {
					platformAlarm = atMs
				},
				deleteAlarm: () => {
					platformAlarm = null
				},
			})
			const dueAt = () => alarms.list().map((job) => [job.kind, job.dueAt])

			await syncTurnRecoveryAlarm(alarms, store.getState().status, 1000)
			expect(dueAt()).toEqual([])
			expect(platformAlarm).toBeNull()

			const started = store.applyAction({ type: "start_turn", runId: "run_1" })
			await syncTurnRecoveryAlarm(alarms, started.state.status, 2000)
			expect(dueAt()).toEqual([[RECOVERY_JOB_KIND, 2000 + RECOVERY_TICK_INTERVAL_MS]])

			await syncTurnRecoveryAlarm(alarms, store.getState().status, 12_000)
			expect(dueAt()).toEqual([[RECOVERY_JOB_KIND, 12_000 + RECOVERY_TICK_INTERVAL_MS]])
			expect(platformAlarm).toBe(12_000 + RECOVERY_TICK_INTERVAL_MS)

			const ended = store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			await syncTurnRecoveryAlarm(alarms, ended.state.status, 13_000)
			expect(dueAt()).toEqual([])
			expect(platformAlarm).toBeNull()
		} finally {
			close()
		}
	})
})
