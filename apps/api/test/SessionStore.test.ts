import { writeFileSync } from "node:fs"
import { ADMISSION_WAIT_MS } from "@checkfu/sdk/Limits"
import { makeDatabaseSampler } from "../src/Sqlite/DatabasePressure.ts"
import { describe, expect, it } from "vitest"
import { MAX_PROCESS_WAKES } from "../src/Session/ProcessWakeLimit.ts"
import { SESSION_MIGRATIONS } from "../src/Session/SessionMigrations.ts"
import { sessionCreateKey } from "../src/Session/SessionRuntimeStore.ts"
import {
	decodeSessionRuntimeJson,
	decodeSessionExtendedContext,
} from "../src/Session/SessionSnapshotCodec.ts"
import {
	decodeSessionTimeUsageOutboxPayload,
	MAX_INLINE_TOOL_RESULT_BYTES,
	WORKSPACE_COMMIT_STEP,
	makeSessionStore,
	queuedInputEventId,
} from "../src/Session/SessionStore.ts"
import type { SubmitUserInputRequest } from "../src/Session/SessionStore.ts"
import { applyMigrations, assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import { sqlAll } from "../src/Sqlite/SqlStorage.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

interface TurnEventFields {
	readonly turn?: number
	readonly tool_use_id?: string
	readonly custom_tool_use_id?: string
	readonly name?: string
	readonly mcp_server_name?: string
	readonly is_error?: boolean
	readonly content?: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
	readonly stop_reason?: { readonly type: string }
	readonly error?: { readonly type: string; readonly message: string }
}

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

	it("records workspace commits for forks without counting them as the turn's steps", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql)
			store.initSession({
				sessionId: "sess_saved",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openrouter/test",
			})
			store.applyAction({ type: "start_turn", runId: "run_1" })
			await store.appendEvent({ eventId: "evt_1", turn: 1, type: "agent.message", payload: {} })
			for (const commitId of ["commit_turn_1", "commit_turn_1_later"]) {
				await store.recordStep({
					runId: "",
					turn: 1,
					kind: WORKSPACE_COMMIT_STEP,
					commitId,
					payload: {},
				})
			}
			expect(store.getState()).toMatchObject({ status: "running", stepsInTurn: 0 })
			expect(store.exportForkSnapshot(1).commitIdAtSeq).toBe("commit_turn_1_later")
		} finally {
			close()
		}
	})

	it("forks a cut inside a turn with the workspace saved by that cut, not by the rest of the turn", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, {
				now: () => {
					clock += 1
					return clock
				},
			})
			store.initSession({
				sessionId: "sess_cut",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openrouter/test",
			})
			let seq = 0
			const event = async (turn: number, type: string) => {
				seq += 1
				await store.appendEvent({ eventId: `evt_${seq}`, turn, type, payload: {} })
				return seq
			}
			const commit = (turn: number, commitId: string) =>
				store.recordStep({ runId: "", turn, kind: WORKSPACE_COMMIT_STEP, commitId, payload: {} })
			const cuts: Record<string, number> = {}
			for (const [turn, commitId] of [
				[1, "commit_f1"],
				[2, "commit_f2"],
			] as const) {
				store.applyAction({ type: "start_turn", runId: `run_${turn}` })
				await event(turn, "user.message")
				await event(turn, "session.status_running")
				cuts[`${turn}_before_write`] = await event(turn, "agent.tool_use")
				await commit(turn, commitId)
				cuts[`${turn}_after_write`] = await event(turn, "agent.tool_result")
				await event(turn, "session.status_idle")
			}
			expect(store.exportForkSnapshot(cuts["1_before_write"]).commitIdAtSeq).toBeNull()
			expect(store.exportForkSnapshot(cuts["1_after_write"]).commitIdAtSeq).toBe("commit_f1")
			expect(store.exportForkSnapshot(cuts["2_before_write"]).commitIdAtSeq).toBe("commit_f1")
			expect(store.exportForkSnapshot(cuts["2_after_write"]).commitIdAtSeq).toBe("commit_f2")
			expect(store.exportForkSnapshot().commitIdAtSeq).toBe("commit_f2")
		} finally {
			close()
		}
	})

	it("paginates 2,000+ events and spills >64 KiB tool results to R2", async () => {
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
		} finally {
			close()
		}
	})

	it("hands an outbox item of a kind a newer release wrote to delivery as that, not as a status sync", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql, { now: () => 1000 })
			store.initSession({
				sessionId: "sess_outbox",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "anthropic/claude-sonnet-4-5",
			})
			sql.exec(
				"INSERT INTO tenant_outbox (kind, payload_json, queued_at, attempts, next_attempt_at, last_error) VALUES ('from_the_next_release', '{}', 0, 0, 0, NULL)",
			)
			const kinds: Array<string> = []
			await store.flushTenantOutbox(async (item) => {
				kinds.push(item.kind)
			}, 1000)
			expect(kinds).toContain("newer_release")
			expect(kinds.filter((kind) => kind === "status_sync").length).toBe(kinds.length - 1)
		} finally {
			close()
		}
	})

	it("delivers what is queued after an item of a newer release, and keeps that item for it", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql, { now: () => 1000 })
			store.initSession({
				sessionId: "sess_rollback",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "anthropic/claude-sonnet-4-5",
			})
			sql.exec("DELETE FROM tenant_outbox")
			for (const kind of ["from_the_next_release", "run_summary", "status_sync"]) {
				sql.exec(
					"INSERT INTO tenant_outbox (kind, payload_json, queued_at, attempts, next_attempt_at, last_error) VALUES (?, '{}', 0, 0, 0, NULL)",
					kind,
				)
			}
			const delivered: Array<string> = []
			const flush = (nowMs: number) =>
				store.flushTenantOutbox(async (item) => {
					if (item.kind === "newer_release") {
						throw new Error("It waits for the release that wrote it.")
					}
					delivered.push(item.kind)
				}, nowMs)
			expect(await flush(1000)).toMatchObject({ flushed: 2, failed: 1, remaining: 1 })
			expect(await flush(1001)).toMatchObject({ attempted: 0, remaining: 1 })
			expect(delivered.toSorted()).toEqual(["run_summary", "status_sync"])
			expect(sqlAll(sql, "SELECT kind, payload_json FROM tenant_outbox")).toMatchObject([
				{ kind: "from_the_next_release", payload_json: "{}" },
			])
		} finally {
			close()
		}
	})

	it("meters a turn's running stretches, not the time it was parked for an answer, and delivers an older machine_usage row as machine time", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, { now: () => clock })
			store.initSession({
				sessionId: "sess_time",
				tenantId: "t_1",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "anthropic/claude-sonnet-4-5",
			})
			const status = async (eventId: string, at: number, type: string, stopReason?: string) => {
				clock = at
				const stop = stopReason === undefined ? {} : { stop_reason: { type: stopReason } }
				await store.appendEvent({ eventId, turn: 1, type, payload: { type, turn: 1, ...stop } })
			}
			await status("sevt_run_1", 2000, "session.status_running")
			await status("sevt_park", 5000, "session.status_idle", "requires_action")
			await status("sevt_park_again", 9000, "session.status_idle", "requires_action")
			await status("sevt_run_2", 60_000, "session.status_running")
			await status("sevt_done", 61_500, "session.status_idle", "end_turn")
			for (const _ of ["first", "repeat"]) {
				await store.appendEvent({
					eventId: "machine_1",
					turn: 1,
					type: "session.machine_used",
					payload: {
						type: "session.machine_used",
						reason: "background_process",
						machine: { started_at: "2026-01-01T00:00:00.000Z", duration_ms: 600_000 },
					},
				})
			}
			sql.exec(
				"INSERT INTO tenant_outbox (kind, payload_json, queued_at, attempts, next_attempt_at, last_error) VALUES ('machine_usage', ?, 0, 0, 0, NULL)",
				JSON.stringify({
					eventId: "sevt_tool_result",
					workspaceId: "t_1",
					sessionId: "sess_time",
					agentId: "agnt_1",
					durationMs: 7,
					occurredAt: 1500,
				}),
			)
			const times: Array<readonly [string, string, number]> = []
			await store.flushTenantOutbox(async (item) => {
				if (item.kind === "time_usage") {
					const payload = decodeSessionTimeUsageOutboxPayload(item.payloadJson)
					times.push([payload.eventId, payload.meter, payload.durationMs])
				}
			}, 100_000)
			expect(times).toEqual([
				["sevt_park", "agent", 3000],
				["sevt_done", "agent", 1500],
				["machine_1", "machine", 600_000],
				["sevt_tool_result", "machine", 7],
			])
		} finally {
			close()
		}
	})

	it("bounds diagnostics to pressure transitions and never reports pending payloads", () => {
		const { sql, close } = makeTestDoSql()
		try {
			makeSessionStore(sql)
			sql.exec(
				"INSERT INTO tenant_outbox (kind,payload_json,queued_at,attempts,next_attempt_at) VALUES ('status_sync','confidential',0,99,999999)",
			)
			let size = 79
			let queries = 0
			const measured = {
				...sql,
				get databaseSize() {
					if (size < 0) {
						throw new Error("unavailable")
					}
					return size
				},
				exec: (...args: Parameters<typeof sql.exec>) => {
					queries++
					return sql.exec(...args)
				},
			}
			const sample = makeDatabaseSampler("SessionDO", measured, 100)
			expect(sample(0)?.blobs).toContain("normal")
			expect(queries).toBe(0)
			size = 80
			expect(sample(1)?.blobs).toEqual([
				"database_pressure",
				"SessionDO",
				"warning",
				"<1MB",
				"growing",
				"tenant_outbox",
			])
			expect(queries).toBe(3)
			expect(sample(2)).toBeUndefined()
			expect(sample(600_001)?.blobs).toContain("stable")
			expect(queries).toBe(3)
			size = 70
			expect(sample(600_002)?.blobs).toContain("shrinking")
			size = 85
			expect(sample(600_003)?.blobs).toContain("warning")
			expect(queries).toBe(6)
			expect(makeDatabaseSampler("SessionDO", measured, null)(0)?.blobs).toContain("unknown")
			size = -1
			expect(sample(600_004)?.blobs).toEqual([
				"database_pressure",
				"SessionDO",
				"unknown",
				"unknown",
				"unknown",
				"none",
			])
			expect(queries).toBe(6)
		} finally {
			close()
		}
	})

	it("archives the heavy events of old settled turns to R2 and still reads every event by sequence", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = new Map<string, Uint8Array>()
		const reads: Array<string> = []
		let clock = 1000
		let failPuts = false
		try {
			const store = makeSessionStore(sql, {
				now: () => (clock += 1),
				spillover: {
					put: async (key, bytes) => {
						if (failPuts) {
							throw new Error("R2 is down")
						}
						r2.set(key, bytes)
					},
					get: async (key) => {
						reads.push(key)
						return r2.get(key) ?? null
					},
				},
			})
			store.initSession({
				sessionId: "sess_archive",
				tenantId: "t_owner",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			const turns = 1000
			const output = "o".repeat(2000)
			for (let turn = 1; turn <= turns; turn += 1) {
				await store.submitUserInput({
					runId: `run_${turn}`,
					inputId: `in_${turn}`,
					text: `ask ${turn}`,
					images: [],
					maxPending: 8,
					eventPayload: { type: "user.message", content: [{ type: "text", text: `ask ${turn}` }] },
				})
				if (store.getState().turn !== turn) {
					store.drainPendingInputs({ runId: `run_${turn}` })
				}
				expect(store.getState().turn).toBe(turn)
				const append = (name: string, type: string, payload: TurnEventFields) =>
					store.appendEvent({
						eventId: `${name}_${turn}`,
						turn,
						type,
						payload: { type, ...payload },
					})
				await append("running", "session.status_running", { turn })
				await append("use", "agent.tool_use", { tool_use_id: `call_${turn}`, name: "bash" })
				await append("result", "agent.tool_result", {
					tool_use_id: `call_${turn}`,
					content: [{ type: "text", text: output }],
				})
				await append("reply", "agent.message", {
					content: [{ type: "text", text: `done ${turn}` }],
				})
				store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
				await append("idle", "session.status_idle", { turn, stop_reason: { type: "end_turn" } })
			}
			const before = await store.readEvents({ afterSeq: 0, limit: 200 })
			const occupied = () =>
				Number(
					sqlAll(
						sql,
						"SELECT (page_count-freelist_count)*page_size AS bytes FROM pragma_page_count,pragma_freelist_count,pragma_page_size",
					)[0]?.bytes,
				)
			const sizeBefore = occupied()
			const sample = makeDatabaseSampler(
				"SessionDO",
				{
					...sql,
					get databaseSize() {
						return occupied()
					},
				},
				sizeBefore,
			)
			expect(sample(0)?.blobs).toContain("critical")
			const bytesBefore = sqlAll(sql, "SELECT SUM(length(payload_json)) AS total FROM events")[0]
				?.total

			let moved = 0
			for (let step = 0; step < turns; step += 1) {
				const archived = await store.archiveTurns(10)
				if (archived === 0) {
					break
				}
				moved += archived
			}
			expect(moved).toBe((turns - 10) * 2)
			expect(r2.size).toBe(turns - 10)
			const bytesAfter = sqlAll(sql, "SELECT SUM(length(payload_json)) AS total FROM events")[0]
				?.total
			expect(Number(bytesAfter)).toBeLessThan(Number(bytesBefore) / 3)
			const sizeAfter = occupied()
			expect(sample(600_000)?.blobs).toContain(
				sizeAfter < sizeBefore ? "shrinking" : sizeAfter === sizeBefore ? "stable" : "growing",
			)
			if (process.env.CHECKFU_SESSION_DB !== undefined) {
				writeFileSync(
					process.env.CHECKFU_SESSION_DB,
					JSON.stringify({ sizeBefore, sizeAfter, bytesBefore, bytesAfter }),
				)
			}

			reads.length = 0
			const recent = await store.readEvents({ order: "desc", limit: 50 })
			expect(recent.data).toHaveLength(50)
			expect(reads).toEqual([])
			expect(store.getRun(turns - 1)).toMatchObject({ status: "settled" })

			const after = await store.readEvents({ afterSeq: 0, limit: 200 })
			expect(after.data).toEqual(before.data)
			expect(new Set(reads).size).toBe(reads.length)
			const result = (await store.readEvents({ afterSeq: 3, limit: 1 })).data[0]
			expect(result?.type).toBe("agent.tool_result")
			expect(JSON.parse(result?.payloadJson ?? "{}")).toMatchObject({ tool_use_id: "call_1" })
			const fork = await store.exportFork(12)
			expect(fork.events.map((event) => event.payloadJson)).toEqual(
				before.data.slice(0, 12).map((event) => event.payloadJson),
			)
			expect(await store.archiveTurns(10)).toBe(0)
			// A search that has passed a turn does not read it again.
			sql.exec("UPDATE events SET archive_r2_key = NULL WHERE turn = 1")
			expect(await store.archiveTurns(10)).toBe(0)
			failPuts = true
			await expect(store.archiveTurns(8)).rejects.toThrow("R2 is down")
			failPuts = false
			expect(await store.archiveTurns(8)).toBe(4)
		} finally {
			close()
		}
	}, 60_000)

	it("flushes the outbox to TenantStore", async () => {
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
					tenant.recordUsageSettlement({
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

	it("queues the messages that steered a turn when it ends without an answer, drops the ones it answered, and queues the ones that came too late", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql, { now: () => 5000 })
			store.initSession({
				sessionId: "sess_steer",
				tenantId: "t_owner",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			const submit = (inputId: string, steeredTurn?: number) =>
				store.submitUserInput({
					runId: `run_${inputId}`,
					inputId,
					text: inputId,
					images: [],
					maxPending: 8,
					eventPayload: { type: "user.message", content: [{ type: "text", text: inputId }] },
					...(steeredTurn === undefined ? {} : { steeredTurn }),
				})
			expect((await submit("first")).status).toBe("started")
			expect(await submit("steer_a", 1)).toMatchObject({ status: "steered", turn: 1 })
			// A message steered at a turn that is no longer running queues instead.
			expect(await submit("late", 7)).toMatchObject({ status: "queued", turn: 2 })
			expect(store.listPendingInputs().map((row) => row.inputId)).toEqual(["late"])

			store.applyAction({ type: "complete_turn", stopReason: "error" })
			expect(store.listPendingInputs().map((row) => row.inputId)).toEqual(["steer_a", "late"])
			expect(store.listPendingInputs().map((row) => row.payload.turn)).toEqual([2, 2])
			// The message the turn never read belongs to the turn that will read it.
			expect(store.getRunForEvent("first")?.turn).toBe(1)
			expect(store.getRunForEvent("steer_a")).toMatchObject({ turn: 2, status: "queued" })

			const drained = store.drainPendingInputs({ runId: "run_2" })
			expect(drained).toMatchObject({ claimed: true, turn: 2 })
			expect(await submit("steer_b", 2)).toMatchObject({ status: "steered", turn: 2 })
			expect(await submit("steer_c", 2)).toMatchObject({ status: "steered", turn: 2 })
			expect(await submit("steer_d", 2)).toMatchObject({ status: "steered", turn: 2 })
			expect(await submit("waits")).toMatchObject({ status: "queued", turn: 3 })
			// The turn answered steer_b. steer_c and steer_d came after its last model call.
			store.applyAction({
				type: "complete_turn",
				stopReason: "end_turn",
				lateInputs: ["steer_d", "steer_c"],
			})
			// They go ahead of the message that was already waiting, in the order they came.
			expect(store.listPendingInputs().map((row) => row.inputId)).toEqual([
				"steer_c",
				"steer_d",
				"waits",
			])
			expect((await submit("steer_b")).status).toBe("duplicate")
			expect(store.getRunForEvent("steer_a")?.turn).toBe(2)
			expect(store.getRunForEvent("steer_b")?.turn).toBe(2)
			expect(store.getRunForEvent("steer_c")?.turn).toBe(3)
			expect(store.getRunForEvent("steer_d")?.turn).toBe(3)
			expect(
				store
					.listEvents()
					.data.filter(({ type }) => type === "user.message_requeued")
					.map(({ payloadJson }) => JSON.parse(payloadJson) as unknown),
			).toEqual([
				{ type: "user.message_requeued", requeued_event_id: "steer_a", turn: 2 },
				{ type: "user.message_requeued", requeued_event_id: "steer_c", turn: 3 },
				{ type: "user.message_requeued", requeued_event_id: "steer_d", turn: 3 },
			])

			expect(store.drainPendingInputs({ runId: "run_3" })).toMatchObject({
				claimed: true,
				turn: 3,
				inputs: [{ event_id: "steer_c" }, { event_id: "steer_d" }, { event_id: "waits" }],
			})
			expect(store.listPendingInputs()).toEqual([])
		} finally {
			close()
		}
	})

	it("puts a steered message ahead only in a turn of its own sender", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql, { now: () => 5000 })
			store.initSession({
				sessionId: "sess_senders",
				tenantId: "t_owner",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			const submit = (inputId: string, actor: string, steeredTurn?: number) =>
				store.submitUserInput({
					runId: `run_${inputId}`,
					inputId,
					text: inputId,
					images: [],
					maxPending: 8,
					eventPayload: { type: "user.message", content: [{ type: "text", text: inputId }], actor },
					...(steeredTurn === undefined ? {} : { steeredTurn }),
				})
			const waiting = () =>
				store.listPendingInputs().map(({ inputId, payload }) => [inputId, payload.turn])
			await submit("first", "ann")
			await submit("bob_waits", "bob")
			await submit("ann_waits", "ann")
			await submit("ann_steers", "ann", 1)
			store.applyAction({ type: "complete_turn", stopReason: "error" })
			expect(waiting()).toEqual([
				["bob_waits", 2],
				["ann_waits", 3],
				["ann_steers", 3],
			])

			store.drainPendingInputs({ runId: "run_2" })
			await submit("bob_steers", "bob", 2)
			store.applyAction({ type: "complete_turn", stopReason: "error" })
			expect(waiting()).toEqual([
				["ann_waits", 3],
				["ann_steers", 3],
				["bob_steers", 4],
			])
		} finally {
			close()
		}
	})

	it("reads each turn as a run, and stores a run once when its settle event lands", async () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeSessionStore(sql, { now: () => (clock += 1) })
			store.initSession({
				sessionId: "sess_runs",
				tenantId: "t_owner",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			const submit = (inputId: string) =>
				store.submitUserInput({
					runId: `run_${inputId}`,
					inputId,
					text: inputId,
					images: [],
					maxPending: 8,
					eventPayload: { type: "user.message", content: [{ type: "text", text: inputId }] },
				})
			const append = (turn: number, eventId: string, type: string, payload: TurnEventFields) =>
				store.appendEvent({ eventId, turn, type, payload: { type, ...payload } })
			const storedTurns = () =>
				sqlAll(sql, "SELECT turn FROM run_records ORDER BY turn").map((row) => row.turn)
			expect(store.getRun(1)).toBeNull()
			expect(store.listRuns()).toEqual({ data: [], nextAfterTurn: null })

			await submit("first")
			const running = await append(1, "run_1", "session.status_running", { turn: 1 })
			await append(1, "use_a", "agent.tool_use", { tool_use_id: "call_a", name: "bash" })
			await append(1, "res_a", "agent.tool_result", { tool_use_id: "call_a", is_error: true })
			await append(1, "use_b", "agent.mcp_tool_use", {
				tool_use_id: "call_b",
				name: "search",
				mcp_server_name: "docs",
			})
			await append(1, "use_b_again", "agent.mcp_tool_use", {
				tool_use_id: "call_b",
				name: "search",
			})
			await append(1, "use_c", "agent.custom_tool_use", { tool_use_id: "call_c", name: "lookup" })
			await append(1, "early", "agent.message", { content: [{ type: "text", text: "Working" }] })
			expect(store.getRun(1)).toMatchObject({
				status: "running",
				firstSeq: 1,
				startedAt: running.createdAt,
				settledBy: null,
				message: null,
				toolCallCount: 3,
			})

			// A message sent while the turn runs is the next run, still waiting.
			await submit("second")
			expect(store.getRun(2)).toMatchObject({ status: "queued", startedAt: null, toolCalls: [] })
			expect(store.getRunForEvent("second")?.turn).toBe(2)
			expect(store.getRun(3)).toBeNull()

			store.applyAction({ type: "pause_for_action", callIds: ["call_c"] })
			const paused = await append(1, "idle_pause", "session.status_idle", {
				turn: 1,
				stop_reason: { type: "requires_action" },
			})
			expect(store.getRun(1)).toMatchObject({ status: "paused", settledBy: { seq: paused.seq } })
			expect(storedTurns()).toEqual([])

			store.applyAction({ type: "resume_action", callId: "call_c" })
			expect(store.getRun(1)).toMatchObject({ status: "running", settledBy: null })
			await append(1, "run_1_again", "session.status_running", { turn: 1 })
			await append(1, "res_c", "user.custom_tool_result", {
				custom_tool_use_id: "call_c",
				is_error: false,
			})
			await append(1, "err", "session.error", { error: { type: "model_error", message: "boom" } })
			const last = await append(1, "final", "agent.message", {
				content: [{ type: "text", text: "Done" }],
			})
			store.applyAction({ type: "complete_turn", stopReason: "error" })
			// Settled in state, its settle event not yet written: still running.
			expect(store.getRun(1)).toMatchObject({ status: "running", settledBy: null })
			const idle = await append(1, "idle_end", "session.status_idle", {
				turn: 1,
				stop_reason: { type: "retries_exhausted" },
			})
			const settled = {
				turn: 1,
				status: "settled",
				firstSeq: 1,
				lastSeq: idle.seq,
				startedAt: running.createdAt,
				settledBy: idle,
				message: last,
				error: expect.objectContaining({ eventId: "err" }),
				toolCalls: [
					{
						type: "agent.tool_use",
						toolUseId: "call_a",
						name: "bash",
						serverName: null,
						isError: true,
					},
					{
						type: "agent.mcp_tool_use",
						toolUseId: "call_b",
						name: "search",
						serverName: "docs",
						isError: null,
					},
					{
						type: "agent.custom_tool_use",
						toolUseId: "call_c",
						name: "lookup",
						serverName: null,
						isError: false,
					},
				],
				toolCallCount: 3,
				actor: null,
				// The failed bash call is not a success, so the custom tool's result is the last one.
				lastSucceeded: {
					type: "agent.custom_tool_use",
					toolUseId: "call_c",
					name: "lookup",
					serverName: null,
					isError: false,
				},
			}
			expect(store.getRun(1)).toEqual(settled)
			expect(storedTurns()).toEqual([1])

			// The stored run is what a read returns: an event written to the turn later does not change it.
			await append(1, "after", "agent.message", { content: [{ type: "text", text: "Later" }] })
			expect(store.getRun(1)).toEqual(settled)
			// A run with no stored record, such as one copied into a fork, is read from its events.
			sql.exec("DELETE FROM run_records")
			expect(store.getRun(1)).toEqual({
				...settled,
				message: expect.objectContaining({ eventId: "after" }),
			})

			expect(store.listRuns().data.map((run) => [run.turn, run.status])).toEqual([
				[1, "settled"],
				[2, "queued"],
			])
			expect(store.listRuns({ limit: 1 })).toMatchObject({ data: [{ turn: 1 }], nextAfterTurn: 1 })
			expect(store.listRuns({ limit: 1, afterTurn: 1 })).toMatchObject({
				data: [{ turn: 2 }],
				nextAfterTurn: null,
			})
			expect(store.listRuns({ order: "desc", limit: 1 })).toMatchObject({
				data: [{ turn: 2 }],
				nextAfterTurn: 2,
			})
			expect(store.listRuns({ order: "desc", afterTurn: 2 })).toMatchObject({
				data: [{ turn: 1 }],
				nextAfterTurn: null,
			})

			// Turn 2 ends with an answer; archiving the idle session afterwards does not change how it ended.
			expect(store.drainPendingInputs({ runId: "run_2" })).toMatchObject({ claimed: true, turn: 2 })
			await append(2, "run_2", "session.status_running", { turn: 2 })
			store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			const answered = await append(2, "idle_2", "session.status_idle", {
				turn: 2,
				stop_reason: { type: "end_turn" },
			})
			store.applyAction({ type: "archive" })
			await append(2, "terminated", "session.status_terminated", { turn: 2 })
			expect(store.getRun(2)).toMatchObject({ status: "settled", settledBy: answered })
			expect(store.getRun(3)).toBeNull()
			expect(storedTurns()).toEqual([2])
		} finally {
			close()
		}
	})

	it("ends a running turn's run with the terminated event that archived it", async () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeSessionStore(sql, { now: () => 1000 })
			store.initSession({
				sessionId: "sess_archived",
				tenantId: "t_owner",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			await store.submitUserInput({
				runId: "run_1",
				inputId: "only",
				text: "only",
				images: [],
				maxPending: 8,
				eventPayload: { type: "user.message", content: [{ type: "text", text: "only" }] },
			})
			store.applyAction({ type: "archive" })
			const terminated = await store.appendEvent({
				eventId: "terminated",
				turn: 1,
				type: "session.status_terminated",
				payload: { type: "session.status_terminated", turn: 1 },
			})
			expect(store.getRun(1)).toMatchObject({
				status: "settled",
				settledBy: terminated,
				error: null,
			})
		} finally {
			close()
		}
	})

	it("rejects submitUserInput pre-validation before writing spillover R2 objects", async () => {
		const { sql, close } = makeTestDoSql()
		const putKeys: Array<string> = []
		const r2 = new Map<string, Uint8Array>()
		const bigPayload = {
			type: "user.message",
			content: [{ type: "text", text: "a".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 2048) }],
		}
		try {
			const store = makeSessionStore(sql, {
				now: () => 5000,
				spillover: {
					put: async (key, bytes) => {
						putKeys.push(key)
						r2.set(key, bytes)
					},
					get: async (key) => r2.get(key) ?? null,
					deleteMany: async (keys) => {
						for (const key of keys) {
							r2.delete(key)
						}
					},
				},
			})
			store.initSession({
				sessionId: "sess_guard",
				tenantId: "t_owner",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})

			// Mismatched tenant must NOT write into owner's R2 prefix.
			const wrongTenant = await store.submitUserInput({
				runId: "run_wrong_tenant",
				inputId: "inp_wrong_tenant",
				text: "big",
				images: [],
				maxPending: 8,
				expectedTenantId: "t_attacker",
				eventPayload: bigPayload,
			})
			expect(wrongTenant).toEqual({ status: "not_found" })
			expect(putKeys).toEqual([])
			expect(r2.size).toBe(0)

			// Valid submission writes spillover once; duplicate inputId must NOT overwrite R2.
			const ok = await store.submitUserInput({
				runId: "run_1",
				inputId: "inp_1",
				text: "big",
				images: [],
				maxPending: 1,
				expectedTenantId: "t_owner",
				eventPayload: bigPayload,
			})
			expect(ok.status).toBe("started")
			expect(putKeys).toHaveLength(1)

			const dup = await store.submitUserInput({
				runId: "run_dup",
				inputId: "inp_1",
				text: "big",
				images: [],
				maxPending: 1,
				expectedTenantId: "t_owner",
				eventPayload: bigPayload,
			})
			expect(dup.status).toBe("duplicate")
			expect(putKeys).toHaveLength(1)

			// Fill pending queue (maxPending = 1), then overflow must NOT write R2.
			const queued = await store.submitUserInput({
				runId: "run_q1",
				inputId: "inp_q1",
				text: "small",
				images: [],
				maxPending: 1,
				expectedTenantId: "t_owner",
			})
			expect(queued.status).toBe("queued")
			const full = await store.submitUserInput({
				runId: "run_q2",
				inputId: "inp_q2",
				text: "big",
				images: [],
				maxPending: 1,
				expectedTenantId: "t_owner",
				eventPayload: bigPayload,
			})
			expect(full).toEqual({ status: "queue_full", queue_length: 1 })
			expect(putKeys).toHaveLength(1)

			// Deleted session must NOT write spillover R2 objects.
			store.patchDetails({ deleted: true })
			const deletedRes = await store.submitUserInput({
				runId: "run_del",
				inputId: "inp_del",
				text: "big",
				images: [],
				maxPending: 8,
				expectedTenantId: "t_owner",
				eventPayload: bigPayload,
			})
			expect(deletedRes).toEqual({ status: "not_found" })
			expect(putKeys).toHaveLength(1)
		} finally {
			close()
		}
	})

	it("stores distinct R2 spillover keys for two recordStep calls in the same runId and millisecond", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = new Map<string, Uint8Array>()
		const decoder = new TextDecoder()
		try {
			const store = makeSessionStore(sql, {
				now: () => 1000,
				spillover: {
					put: async (key, bytes) => {
						r2.set(key, bytes)
					},
					get: async (key) => r2.get(key) ?? null,
				},
			})
			store.initSession({
				sessionId: "sess_step_ms",
				tenantId: "t_acme",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			store.applyAction({ type: "start_turn", runId: "run_same_ms" })

			const first = await store.recordStep({
				runId: "run_same_ms",
				turn: 1,
				kind: "tool_step",
				payload: { tag: "first", data: "1".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
			})
			const second = await store.recordStep({
				runId: "run_same_ms",
				turn: 1,
				kind: "tool_step",
				payload: { tag: "second", data: "2".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
			})

			const firstStub = JSON.parse(first.payloadJson) as { readonly spillover_r2_key: string }
			const secondStub = JSON.parse(second.payloadJson) as { readonly spillover_r2_key: string }
			expect(firstStub.spillover_r2_key).not.toBe(secondStub.spillover_r2_key)
			expect(r2.size).toBe(2)
			expect(JSON.parse(decoder.decode(r2.get(firstStub.spillover_r2_key))).tag).toBe("first")
			expect(JSON.parse(decoder.decode(r2.get(secondStub.spillover_r2_key))).tag).toBe("second")
		} finally {
			close()
		}
	})

	it("prunes session_idempotency rows older than 24h while retaining recent rows", () => {
		const { sql, db, close } = makeTestDoSql()
		let clock = 1_700_000_000_000
		const ONE_HOUR_MS = 60 * 60 * 1000
		try {
			const store = makeSessionStore(sql, { now: () => clock })
			store.initSession({
				sessionId: "sess_idem_prune",
				tenantId: "t_acme",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})

			store.claimIdempotency({ key_hash: "old_1", fingerprint: "fp1", result_json: '{"a":1}' })
			store.claimIdempotency({ key_hash: "old_2", fingerprint: "fp2", result_json: '{"a":2}' })

			const listIdempotencyKeys = () =>
				db
					.prepare("SELECT key_hash FROM session_idempotency ORDER BY key_hash ASC")
					.all()
					.map((row) => String(row["key_hash"]))

			// 23 hours later: still fresh.
			clock += 23 * ONE_HOUR_MS
			store.claimIdempotency({ key_hash: "fresh_1", fingerprint: "fp3", result_json: '{"a":3}' })
			expect(listIdempotencyKeys()).toEqual(["fresh_1", "old_1", "old_2"])

			// 2 hours later (25h after old_1/old_2, 2h after fresh_1): writing a new key prunes >24h rows.
			clock += 2 * ONE_HOUR_MS
			store.claimIdempotency({ key_hash: "fresh_2", fingerprint: "fp4", result_json: '{"a":4}' })
			expect(listIdempotencyKeys()).toEqual(["fresh_1", "fresh_2"])

			// Explicit batch-capped prune respects limit and deletes oldest rows first.
			clock += 25 * ONE_HOUR_MS
			expect(store.pruneIdempotency(clock, { limit: 1 })).toBe(1)
			expect(listIdempotencyKeys()).toHaveLength(1)
		} finally {
			close()
		}
	})

	it("keeps the record of the request that created the session past the 24h window", () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1_700_000_000_000
		try {
			const store = makeSessionStore(sql, { now: () => clock })
			store.initSession({
				sessionId: "sess_idem_create",
				tenantId: "t_acme",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			const created = { key_hash: sessionCreateKey("order-17"), fingerprint: "body_a" }
			expect(store.claimIdempotency({ ...created, result_json: '{"created":true}' })).toEqual({
				status: "claimed",
			})

			clock += 40 * 24 * 60 * 60 * 1000
			store.claimIdempotency({ key_hash: "evt:later", fingerprint: "fp", result_json: "{}" })
			expect(store.pruneIdempotency(clock)).toBe(0)
			expect(store.claimIdempotency({ ...created, result_json: "{}" })).toEqual({
				status: "reused",
				result_json: '{"created":true}',
			})
			expect(
				store.claimIdempotency({ ...created, fingerprint: "body_b", result_json: "{}" }),
			).toEqual({ status: "conflict" })
		} finally {
			close()
		}
	})

	it("cleans up staged spillover on concurrent submitUserInput race and keeps importForkEvents idempotent", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = new Map<string, Uint8Array>()
		let clock = 10_000
		let deleteOnPut = false
		let maxConcurrentR2 = 0
		let activeR2 = 0
		try {
			const store = makeSessionStore(sql, {
				now: () => (clock += 1),
				spillover: {
					put: async (key, bytes) => {
						activeR2 += 1
						maxConcurrentR2 = Math.max(maxConcurrentR2, activeR2)
						try {
							if (deleteOnPut) {
								store.patchDetails({ deleted: true })
							}
							await Promise.resolve()
							r2.set(key, bytes)
						} finally {
							activeR2 -= 1
						}
					},
					get: async (key) => {
						activeR2 += 1
						maxConcurrentR2 = Math.max(maxConcurrentR2, activeR2)
						try {
							await Promise.resolve()
							return r2.get(key) ?? null
						} finally {
							activeR2 -= 1
						}
					},
					deleteMany: async (keys) => {
						for (const key of keys) {
							r2.delete(key)
						}
					},
				},
			})
			store.initSession({
				sessionId: "sess_race",
				tenantId: "t_acme",
				agentId: "agnt_1",
				agentVersion: 1,
				environmentId: "env_1",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})

			// Simulate concurrent deletion during async spillover.put -> staged object is cleaned up.
			deleteOnPut = true
			const raced = await store.submitUserInput({
				runId: "run_race",
				inputId: "inp_race",
				text: "big",
				images: [],
				maxPending: 8,
				expectedTenantId: "t_acme",
				eventPayload: { output: "r".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 512) },
			})
			deleteOnPut = false
			expect(raced).toEqual({ status: "not_found" })
			expect(r2.size).toBe(0)

			// Seed 10 source spillover objects and verify bounded concurrency (<= 6) + defense-in-depth no-op.
			const forkDb = makeTestDoSql()
			try {
				const forkStore = makeSessionStore(forkDb.sql, {
					now: () => (clock += 1),
					spillover: {
						put: async (key, bytes) => {
							activeR2 += 1
							maxConcurrentR2 = Math.max(maxConcurrentR2, activeR2)
							try {
								await Promise.resolve()
								r2.set(key, bytes)
							} finally {
								activeR2 -= 1
							}
						},
						get: async (key) => {
							activeR2 += 1
							maxConcurrentR2 = Math.max(maxConcurrentR2, activeR2)
							try {
								await Promise.resolve()
								return r2.get(key) ?? null
							} finally {
								activeR2 -= 1
							}
						},
						deleteMany: async (keys) => {
							for (const key of keys) {
								r2.delete(key)
							}
						},
					},
				})
				forkStore.initSession({
					sessionId: "sess_fork_bounded",
					tenantId: "t_acme",
					agentId: "agnt_1",
					agentVersion: 1,
					environmentId: "env_1",
					harness: "pi",
					model: "openai/gpt-4o-mini",
				})
				const sourceEvents = Array.from({ length: 10 }, (_, idx) => {
					const srcKey = `session-spillover/t_acme/sess_src/evt_${idx}.json`
					r2.set(srcKey, new TextEncoder().encode(JSON.stringify({ idx })))
					return {
						seq: idx + 1,
						eventId: `evt_${idx}`,
						turn: 1,
						type: "agent.tool_result",
						payloadJson: JSON.stringify({ spilled: true, spillover_r2_key: srcKey }),
						spilloverR2Key: srcKey,
						bytes: 200_000,
						commitId: null,
						createdAt: 1000 + idx,
					}
				})
				maxConcurrentR2 = 0
				await forkStore.importForkEvents(sourceEvents, "commit_initial")
				expect(maxConcurrentR2).toBeLessThanOrEqual(6)
				expect(forkStore.getState().headCommitId).toBe("commit_initial")
				expect(forkStore.getState().turn).toBe(1)

				// Advance fork and call importForkEvents again -> strict defense-in-depth no-op!
				forkStore.applyAction({ type: "start_turn", runId: "run_f2" })
				await forkStore.recordStep({
					runId: "run_f2",
					turn: 2,
					kind: "model_step",
					commitId: "commit_turn_2",
					payload: { ok: true },
				})
				forkStore.applyAction({ type: "complete_turn", stopReason: "end_turn" })
				await forkStore.importForkEvents(sourceEvents, "commit_clobber")
				expect(forkStore.getState().headCommitId).toBe("commit_turn_2")
				expect(forkStore.getState().turn).toBe(2)
			} finally {
				forkDb.close()
			}
		} finally {
			close()
		}
	})
})

it("takes a message an earlier release dropped out of the next turn, and leaves a waiting one in it", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeSessionStore(sql, { now: () => 1000 })
		store.initSession({
			sessionId: "sess_dropped",
			tenantId: "t_1",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "provider/model",
		})
		const send = (inputId: string, waits: boolean) =>
			store.submitUserInput({
				runId: `run_${inputId}`,
				inputId,
				text: inputId,
				images: [],
				maxPending: 5,
				eventPayload: { type: "user.message", content: [], actor: inputId },
				...(waits ? { awaitingAdmission: true } : {}),
			})
		await send("alice", true)
		await send("carol", true)
		sql.exec("DELETE FROM pending_inputs WHERE input_id = 'alice'")
		// An earlier release gave every waiting message the next turn.
		sql.exec("UPDATE events SET turn = 1")
		sql.exec("UPDATE pending_inputs SET payload_json = json_set(payload_json, '$.turn', 1)")
		sql.exec("ALTER TABLE scheduled_inputs DROP COLUMN repeat_json")
		sql.exec("ALTER TABLE tool_confirmations DROP COLUMN input_schema_json")
		sql.exec("DROP TABLE subagent_model_requests")
		sql.exec("ALTER TABLE session_meta DROP COLUMN unreported_micro_usd")
		for (const column of [
			"spend_turn",
			"run_limit_micro_usd",
			"unreported_micro_usd",
			"unreported_final",
		]) {
			sql.exec(`ALTER TABLE subagent_sessions DROP COLUMN ${column}`)
		}
		sql.exec(
			"UPDATE session_meta SET state_json = json_set(state_json, '$.spend.settledMicroUsd', 700)",
		)
		sql.exec("UPDATE schema_meta SET schema_version = 26")

		const after = makeSessionStore(sql, { now: () => 2000 })
		expect(after.getTurnActor(1)).toBe("carol")
		// Its parent was never told of this.
		expect(after.getUnreportedSpend()).toBe(700)
		expect(after.listEvents().data.map(({ eventId, turn }) => [eventId, turn])).toEqual([
			["alice", 0],
			["carol", 1],
		])
		expect(after.drainPendingInputs({ runId: "run_after" })).toMatchObject({
			claimed: true,
			turn: 1,
			inputs: [{ event_id: "carol" }],
		})
		expect(after.getRun(1)).toMatchObject({ actor: "carol" })
	} finally {
		close()
	}
})

const waitingStore = (parentSessionId: string | null = null) => {
	const { sql, close } = makeTestDoSql()
	const store = makeSessionStore(sql, { now: () => 1000 })
	store.initSession({
		sessionId: "sess_waiting",
		tenantId: "t_1",
		agentId: "agnt_1",
		agentVersion: 1,
		environmentId: "env_1",
		harness: "pi",
		model: "provider/model",
		parentSessionId,
	})
	const send = (
		inputId: string,
		actor: string,
		more: Pick<
			SubmitUserInputRequest,
			"steeredTurn" | "awaitingAdmission" | "verify" | "replay" | "run_spend_limit_micro_usd"
		> = {},
	) =>
		store.submitUserInput({
			runId: `run_${inputId}`,
			inputId,
			text: inputId,
			images: [],
			maxPending: 2,
			eventPayload: { type: "user.message", content: [], actor },
			...more,
		})
	const waiting = () =>
		store.listPendingInputs().map(({ inputId, payload }) => [inputId, payload.turn])
	const logged = () => store.listEvents().data.map(({ eventId, turn }) => [eventId, turn])
	return { store, send, waiting, logged, close, sql }
}

const configuredRun = { verify: { command: "true" }, run_spend_limit_micro_usd: 7 }

it("keeps ordinary messages after a configured run on their own turn across cancellation and restart", async () => {
	const { store, sql, send, waiting, close } = waitingStore()
	try {
		await send("active", "alice")
		await send("checked", "alice", configuredRun)
		await send("plain", "alice")
		expect(waiting()).toEqual([
			["checked", 2],
			["plain", 3],
		])
		await store.cancelPendingInput("checked")
		await send("followup", "alice")
		expect(waiting()).toEqual([
			["plain", 3],
			["followup", 3],
		])
		const reopened = makeSessionStore(sql, { now: () => 2000 })
		reopened.applyAction({ type: "complete_turn", stopReason: "end_turn" })
		expect(reopened.drainPendingInputs({ runId: "run_plain" })).toMatchObject({
			turn: 3,
			inputs: [{ text: "plain" }, { text: "followup" }],
		})
		const context = decodeSessionExtendedContext(reopened.getDetails().system_context_json)
		expect(context.verify_steps?.["2"]).toBeUndefined()
		expect(context.run_spend_limits?.["2"]).toBeUndefined()
	} finally {
		close()
	}
})

it.each(["late", "checked"])(
	"keeps settings only with their owner when cancelling %s after a late steer",
	async (cancel) => {
		const { store, send, waiting, sql, close } = waitingStore()
		try {
			await send("active", "alice")
			await send("late", "alice", { steeredTurn: 1 })
			await send("checked", "alice", configuredRun)
			store.applyAction({ type: "complete_turn", stopReason: "end_turn", lateInputs: ["late"] })
			expect(waiting()).toEqual([
				["late", 2],
				["checked", 2],
			])
			const reopened = makeSessionStore(sql, { now: () => 2000 })
			await reopened.cancelPendingInput(cancel)
			const context = decodeSessionExtendedContext(reopened.getDetails().system_context_json)
			expect(context.verify_steps?.["2"]).toEqual(
				cancel === "checked" ? undefined : configuredRun.verify,
			)
			expect(context.run_spend_limits?.["2"]).toEqual(cancel === "checked" ? undefined : 7)
		} finally {
			close()
		}
	},
)

it.each(["first", "second", "expire"])(
	"preserves a legacy mixed turn's cap while an original message remains (%s)",
	async (action) => {
		const { send, sql, close } = waitingStore()
		try {
			await send("first", "alice", { run_spend_limit_micro_usd: 7, awaitingAdmission: true })
			await send("second", "alice", { awaitingAdmission: true })
			// Older rows named only the turn. Either message could have supplied the cap.
			sql.exec(
				"UPDATE pending_inputs SET payload_json = json_set(payload_json, '$.turn', 1) WHERE input_id = 'second'",
			)
			sql.exec("UPDATE events SET turn = 1 WHERE event_id = 'second'")
			const reopened = makeSessionStore(sql, { now: () => 2000 })
			if (action === "expire") {
				await reopened.appendEvent({
					eventId: queuedInputEventId("sess_waiting", "first"),
					turn: 0,
					type: "session.status_queued",
					payload: {},
				})
				expect(reopened.dropLateInputs(1000 + ADMISSION_WAIT_MS)).not.toBeNull()
			} else {
				await reopened.cancelPendingInput(action)
			}
			const remaining = action === "second" ? "first" : "second"
			expect(reopened.listPendingInputs().map(({ inputId }) => inputId)).toEqual([remaining])
			const cap = () =>
				decodeSessionExtendedContext(reopened.getDetails().system_context_json).run_spend_limits?.[
					"1"
				]
			expect(cap()).toEqual(7)
			await reopened.cancelPendingInput(remaining)
			expect(cap()).toBeUndefined()
		} finally {
			close()
		}
	},
)

it("releases scheduled messages after a configured turn", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("active", "alice")
		await send("checked", "alice", configuredRun)
		store.scheduleUserMessage({
			inputId: "due",
			text: "due",
			images: [],
			eventPayload: { type: "user.message", content: [], actor: "alice" },
			scheduledFor: 2000,
			maxScheduled: 5,
			atMs: 1000,
		})
		store.releaseScheduledInput("due", 2000)
		expect(waiting()).toEqual([
			["checked", 2],
			["due", 3],
		])
	} finally {
		close()
	}
})

it.each([
	{ verify: { command: "true" } },
	{ replay: [{ name: "lookup", input: {}, content: "ok", is_error: false }] },
])(
	"starts the older message first when a configured run arrives before admission (%j)",
	async (settings) => {
		const { sql, send, close } = waitingStore()
		try {
			await send("first", "alice", { awaitingAdmission: true })
			expect(await send("configured", "alice", settings)).toMatchObject({
				status: "queued",
				turn: 2,
				startsWaiting: true,
			})
			const reopened = makeSessionStore(sql, { now: () => 2000 })
			expect(reopened.drainPendingInputs({ runId: "run_first" })).toMatchObject({
				claimed: true,
				turn: 1,
				inputs: [{ text: "first" }],
			})
			reopened.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			expect(reopened.drainPendingInputs({ runId: "run_configured" })).toMatchObject({
				claimed: true,
				turn: 2,
				inputs: [{ text: "configured" }],
			})
		} finally {
			close()
		}
	},
)

it("queues a late steer behind the messages already waiting, in a turn of its own sender", async () => {
	const { store, send, waiting, logged, close } = waitingStore()
	try {
		await send("one", "alice")
		await send("b", "bob")
		await send("late", "alice", { steeredTurn: 1 })
		await send("later", "bob", { steeredTurn: 1 })
		store.applyAction({ type: "complete_turn", stopReason: "interrupted" })
		expect(waiting()).toEqual([
			["b", 2],
			["late", 3],
			["later", 4],
		])
		expect(logged()).toEqual([
			["one", 1],
			["b", 2],
			["late", 3],
			["later", 4],
			["late_requeued_1", 1],
			["later_requeued_1", 1],
		])
	} finally {
		close()
	}
})

it("drops a message handed to a waiting turn when the session is archived", async () => {
	const { store, send, waiting, logged, close } = waitingStore()
	try {
		await send("one", "alice")
		await send("handed", "alice", { steeredTurn: 1 })
		store.applyAction({ type: "pause_for_action", callIds: ["call_1"] })
		store.applyAction({ type: "archive" })
		expect(waiting()).toEqual([])
		expect(logged().map(([id]) => id)).toEqual(["one", "handed"])
	} finally {
		close()
	}
})

it("gives no message the turn number a message left when it was handed to the running turn", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("one", "alice")
		await send("a", "alice")
		await send("b", "bob")
		expect(store.steerPendingInput("a", 1)).toMatchObject({ type: "user.message_steered" })
		expect(waiting()).toEqual([["b", 3]])
		await send("c", "alice")
		expect(store.steerPendingInput("c", 1)).not.toBeNull()
		await send("d", "alice")
		expect(waiting()).toEqual([
			["b", 3],
			["d", 5],
		])
		store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
		expect(store.drainPendingInputs({ runId: "run_b" })).toMatchObject({ claimed: true, turn: 3 })
		expect(store.getRun(2)).toBeNull()
		expect(store.getRunForEvent("a")).toMatchObject({ turn: 1 })
	} finally {
		close()
	}
})

it("gives no message the turn number of a message that was taken back", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("one", "alice")
		await send("a", "bob")
		expect(await store.cancelPendingInput("a")).toMatchObject({ type: "taken_back" })
		await send("b", "bob")
		expect(waiting()).toEqual([["b", 3]])
		expect(await store.cancelPendingInput("b")).toMatchObject({ type: "taken_back" })
		store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
		expect(await send("next", "alice")).toMatchObject({ status: "started", turn: 4 })
		expect(store.getRun(2)).toBeNull()
		expect(store.getRun(3)).toBeNull()
	} finally {
		close()
	}
})

it("still begins a session at turn 1 after its first message was taken back before it ran", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("never", "alice", { awaitingAdmission: true })
		expect(waiting()).toEqual([["never", 1]])
		expect(await store.cancelPendingInput("never")).toMatchObject({ type: "taken_back" })
		expect(await send("one", "bob")).toMatchObject({ status: "started", turn: 1 })
	} finally {
		close()
	}
})

it("gives a taken-back number to nobody while an earlier message still waits for the session's first turn", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("first", "alice", { awaitingAdmission: true })
		await send("a", "bob", { awaitingAdmission: true })
		expect(await store.cancelPendingInput("a")).toMatchObject({ type: "taken_back" })
		await send("b", "bob", { awaitingAdmission: true })
		expect(waiting()).toEqual([
			["first", 1],
			["b", 3],
		])
	} finally {
		close()
	}
})

it("starts the next turn above the number a handed-over message left when nothing waits", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("one", "alice")
		await send("a", "alice")
		store.steerPendingInput("a", 1)
		store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
		expect(waiting()).toEqual([])
		expect(await send("next", "alice")).toMatchObject({ status: "started", turn: 3 })
		expect(store.getRun(2)).toBeNull()
	} finally {
		close()
	}
})

it("gives a scheduled message that comes due a turn of its own sender", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("one", "alice")
		await send("b", "bob")
		for (const [inputId, actor] of [
			["due", "bob"],
			["due_too", "alice"],
		] as const) {
			store.scheduleUserMessage({
				inputId,
				text: inputId,
				images: [],
				eventPayload: { type: "user.message", content: [], actor },
				scheduledFor: 2000,
				maxScheduled: 5,
				atMs: 1000,
			})
			store.releaseScheduledInput(inputId, 2000)
		}
		expect(waiting()).toEqual([
			["b", 2],
			["due", 2],
			["due_too", 3],
		])
	} finally {
		close()
	}
})

it("moves a repeating message to its next time, sends missed times once, and skips a time while the last one waits", async () => {
	const { store, send, waiting, close } = waitingStore()
	const day = 86_400_000
	const nine = Date.parse("2026-06-01T09:00:00Z")
	const held = () => store.listScheduledInputs().map((row) => [row.inputId, row.scheduledFor])
	try {
		await send("one", "alice")
		const repeat = { expression: "0 9 * * *", timezone: "UTC" }
		for (const [inputId, scheduledFor] of [
			["plan", nine],
			["plan_b", nine + day],
		] as const) {
			store.scheduleUserMessage({
				inputId,
				text: inputId,
				images: [],
				eventPayload: { type: "user.message", content: [], actor: "alice" },
				scheduledFor,
				repeat,
				maxScheduled: 5,
				atMs: 1000,
			})
		}
		expect(store.releaseScheduledInput("plan", nine - 1)).toBeNull()
		expect(held()[0]).toEqual(["plan", nine])

		expect(store.releaseScheduledInput("plan", nine)?.eventId).toBe(`plan_${nine}`)
		expect(store.releaseScheduledInput("plan", nine)).toBeNull()
		expect(held()).toContainEqual(["plan", nine + day])
		expect(waiting()).toEqual([[`plan_${nine}`, 2]])

		// Another message whose name starts the same does not hold this one back, and is not held back by it.
		expect(store.releaseScheduledInput("plan_b", nine + day)?.eventId).toBe(`plan_b_${nine + day}`)
		expect(store.releaseScheduledInput("plan", nine + day)).toBeNull()
		expect(waiting()).toHaveLength(2)

		await store.cancelPendingInput(`plan_${nine}`)
		expect(store.releaseScheduledInput("plan", nine + 5 * day + 1)?.eventId).toBe(
			`plan_${nine + 2 * day}`,
		)
		expect(held()).toContainEqual(["plan", nine + 6 * day])

		expect(await store.cancelPendingInput("plan")).toEqual({ type: "unscheduled" })
		expect(held()).toEqual([["plan_b", nine + 2 * day]])
		store.applyAction({ type: "archive" })
		expect(held()).toEqual([])
	} finally {
		close()
	}
})

it("starts turns for ended processes until too many in a row, an interrupt, or a run that took the result", async () => {
	const { store, send, waiting, logged, close } = waitingStore()
	const wake = (inputId: string, turn: number) => {
		const wakes = store.nextProcessWake(turn)
		if (wakes !== null) {
			store.scheduleUserMessage({
				inputId,
				text: inputId,
				images: [],
				eventPayload: { type: "user.message", content: [], process_wakes: wakes },
				scheduledFor: 1000,
				maxScheduled: 5,
				atMs: 1000,
			})
		}
		return wakes
	}
	const interrupt = (turn: number) =>
		store.appendEvent({ eventId: `stop_${turn}`, turn, type: "user.interrupt", payload: {} })
	try {
		await send("one", "alice")
		// Each counts the one before it, whichever turn started its process, also while that one is still held.
		expect(["p1", "p2", "p3"].map((id) => wake(id, 1))).toEqual([1, 2, 3])
		store.releaseScheduledInput("p1", 1000)
		store.releaseScheduledInput("p2", 1000)
		expect(waiting()).toHaveLength(2)

		await interrupt(1)
		expect(waiting()).toEqual([])
		expect(store.listScheduledInputs()).toEqual([])
		expect(logged()).toContainEqual(["p1", 0])
		expect(store.nextProcessWake(1)).toBeNull()

		store.applyAction({ type: "complete_turn", stopReason: "interrupted" })
		await send("two", "alice")
		expect(store.nextProcessWake(1)).toBeNull()
		for (let count = 1; count <= MAX_PROCESS_WAKES; count += 1) {
			expect(wake(`again_${count}`, 2)).toBe(count)
			store.releaseScheduledInput(`again_${count}`, 1000)
		}
		expect(wake("one_too_many", 2)).toBeNull()
		await send("three", "alice", { steeredTurn: 2 })
		expect(store.nextProcessWake(2)).toBe(1)
	} finally {
		close()
	}

	const step = waitingStore()
	try {
		await step.store.submitUserInput({
			runId: "run_step",
			inputId: "step",
			automationId: "auto_1",
			text: "step",
			images: [],
			maxPending: 2,
			eventPayload: { type: "user.message", content: [] },
		})
		expect(step.store.nextProcessWake(1)).toBeNull()
		step.store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
		await step.send("a person goes on", "alice")
		expect(step.store.nextProcessWake(2)).toBe(1)
	} finally {
		step.close()
	}

	const child = waitingStore("sess_parent")
	try {
		await child.send("task", "alice")
		// A fork names its source as the parent too, and a person goes on with it.
		expect(child.store.nextProcessWake(1)).toBe(1)
		child.store.patchDetails({ metadata_json: '{"parent_session_id":"sess_parent"}' })
		expect(child.store.resultTakenBy(1)).toBe("parent")
		expect(child.store.nextProcessWake(1)).toBeNull()
	} finally {
		child.close()
	}
})

it("takes another sender's message while a full queue is held, and lets the held turn start first", async () => {
	const { store, send, waiting, close } = waitingStore()
	try {
		await send("one", "alice")
		await send("a1", "alice")
		await send("a2", "alice")
		store.applyAction({ type: "complete_turn", stopReason: "refusal" })
		expect(await send("b", "bob")).toMatchObject({
			status: "queued",
			turn: 3,
			startsWaiting: true,
		})
		expect(store.getState()).toMatchObject({ status: "idle", lastStopReason: null })
		expect(store.drainPendingInputs({ runId: "run_a" })).toMatchObject({
			claimed: true,
			turn: 2,
			inputs: [{ event_id: "a1" }, { event_id: "a2" }],
		})
		expect(waiting()).toEqual([["b", 3]])
	} finally {
		close()
	}
})

it("leaves the turns of a fork that is still being copied where they are", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeSessionStore(sql, { now: () => 1000 })
		store.initSession({
			sessionId: "sess_fork",
			tenantId: "t_1",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "provider/model",
		})
		const copied = [
			["asked", 1, "user.message", {}],
			["running", 1, "session.status_running", {}],
			["idle", 1, "session.status_idle", { stop_reason: { type: "end_turn" } }],
			["asked_again", 2, "user.message", {}],
		] as const
		for (const [eventId, turn, type, payload] of copied) {
			await store.appendEvent({ eventId, turn, type, payload: { type, ...payload } })
		}
		sql.exec("ALTER TABLE scheduled_inputs DROP COLUMN repeat_json")
		sql.exec("ALTER TABLE tool_confirmations DROP COLUMN input_schema_json")
		sql.exec("DROP TABLE subagent_model_requests")
		sql.exec("ALTER TABLE session_meta DROP COLUMN unreported_micro_usd")
		for (const column of [
			"spend_turn",
			"run_limit_micro_usd",
			"unreported_micro_usd",
			"unreported_final",
		]) {
			sql.exec(`ALTER TABLE subagent_sessions DROP COLUMN ${column}`)
		}
		sql.exec("UPDATE schema_meta SET schema_version = 26")

		const after = makeSessionStore(sql, { now: () => 2000 })
		expect(after.listEvents().data.map(({ eventId, turn }) => [eventId, turn])).toEqual(
			copied.map(([eventId, turn]) => [eventId, turn]),
		)
	} finally {
		close()
	}
})

it.each(["success", "failure"] as const)(
	"ignores a late outbox %s after another isolate has reclaimed delivery",
	async (result) => {
		const { sql, close } = makeTestDoSql()
		try {
			applyMigrations(sql, SESSION_MIGRATIONS.slice(0, 19), 1)
			sql.exec(
				"INSERT INTO tenant_outbox (kind,payload_json,queued_at,attempts,next_attempt_at) VALUES ('status_sync','{}',1000,0,1000)",
			)
			const first = makeSessionStore(sql)
			let releaseFirst!: () => void
			let releaseSecond!: () => void
			const a = first.flushTenantOutbox(async () => {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve
				})
				if (result === "failure") {
					throw new Error("lost response")
				}
			}, 1000)
			const fresh = makeSessionStore(sql)
			expect(fresh.nextOutboxAttemptAt()).toBe(61_000)
			const b = fresh.flushTenantOutbox(
				() =>
					new Promise<void>((resolve) => {
						releaseSecond = resolve
					}),
				61_001,
			)
			releaseFirst()
			const stale = await a
			const c = await fresh.flushTenantOutbox(async () => {}, 61_002)
			releaseSecond()
			expect(stale).toMatchObject({ attempted: 1, failed: 0, flushed: 0, remaining: 1, stuck: 0 })
			expect(c.attempted).toBe(0)
			expect(fresh.nextOutboxAttemptAt()).toBe(121_001)
			expect(await b).toMatchObject({ flushed: 1, failed: 0, remaining: 0 })
			expect(fresh.nextOutboxAttemptAt()).toBeNull()
		} finally {
			close()
		}
	},
)

it("keeps the winning large tool answer when a competing upload finishes last", async () => {
	const { sql, close } = makeTestDoSql()
	const objects = new Map<string, Uint8Array>()
	const release = Promise.withResolvers<void>()
	try {
		let first = true
		const store = makeSessionStore(sql, {
			spillover: {
				put: async (key, bytes) => {
					if (first) {
						first = false
						await release.promise
					}
					objects.set(key, bytes)
				},
				get: async (key) => objects.get(key) ?? null,
				delete: async (key) => {
					objects.delete(key)
				},
			},
		})
		store.initSession({
			sessionId: "sess_compete",
			tenantId: "t_1",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "openrouter/test",
		})
		store.applyAction({ type: "start_turn", runId: "run_1" })
		store.putToolConfirmation({
			id: "id",
			turn: 1,
			tool_use_id: "call",
			tool_name: "look",
			kind: "custom_tool",
			input_json: "{}",
		})
		store.applyAction({ type: "pause_for_action", callIds: ["call"] })
		const submit = (text: string) =>
			store.commitToolAnswer({
				turn: 1,
				decision: { id: "id", status: "returned", result_json: JSON.stringify(text) },
				event: {
					eventId: "evt_shared",
					type: "user.custom_tool_result",
					turn: 1,
					payload: { text: text.repeat(MAX_INLINE_TOOL_RESULT_BYTES) },
				},
			})
		const late = submit("late")
		const winner = await submit("winner")
		release.resolve()
		expect(await late).toBeNull()
		const bytes = objects.get(winner?.event?.spilloverR2Key ?? "")
		expect(new TextDecoder().decode(bytes?.slice(0, 60))).toContain("winner")
		expect(objects.size).toBe(1)
	} finally {
		close()
	}
})

it("samples scheduled, due, claimed, empty and unreadable tenant queues separately", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeSessionStore(sql)
		expect(store.sampleTenantOutbox(10)[0]?.state).toBe("empty")
		sql.exec(
			"INSERT INTO tenant_outbox (kind, payload_json, queued_at, attempts, next_attempt_at) VALUES ('future_kind','{}',10,2,1000)",
		)
		expect(store.sampleTenantOutbox(500)).toMatchObject([
			{ kind: "newer_release", state: "delayed", ageMs: 490, overdueMs: 0 },
		])
		expect(store.sampleTenantOutbox(1050)).toMatchObject([
			{ state: "due", ageMs: 1040, overdueMs: 50 },
		])
		const gate = Promise.withResolvers<void>()
		const flush = store.flushTenantOutbox(() => gate.promise, 1050)
		expect(store.sampleTenantOutbox(1100)[0]?.state).toBe("in_flight")
		gate.resolve()
		await flush
		sql.exec("DROP TABLE tenant_outbox")
		expect(store.sampleTenantOutbox(1150)[0]?.state).toBe("unknown")
	} finally {
		close()
	}
})

it("takes another model in the step that checks no turn runs or waits on an answer", () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeSessionStore(sql)
		store.initSession({
			sessionId: "sess_runtime",
			tenantId: "t_1",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "gpt-4o-mini",
		})
		const select = (id: string) => store.selectRuntime({ harness: "pi", model: { id } })
		const runtime = () => decodeSessionRuntimeJson(store.getDetails().runtime_json)
		const first = { harness: "pi", model: { id: "gpt-4o" }, generation: 1 }

		expect(select("gpt-4o")).toBe("selected")
		expect(runtime()).toEqual(first)
		expect(select("gpt-4o")).toBe("selected")
		expect(runtime()).toEqual(first)

		store.applyAction({ type: "start_turn", runId: "run_1" })
		expect(select("gpt-4o-mini")).toBe("running")
		store.applyAction({ type: "pause_for_action", callIds: ["call_1"] })
		expect(select("gpt-4o-mini")).toBe("requires_action")
		expect(runtime()).toEqual(first)

		store.applyAction({ type: "resume_action", callId: "call_1" })
		store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
		expect(select("gpt-4o-mini")).toBe("selected")
		expect(runtime()).toEqual({ harness: "pi", model: { id: "gpt-4o-mini" }, generation: 2 })

		store.applyAction({ type: "archive" })
		expect(select("gpt-4o")).toBe("terminated")
		expect(runtime()?.generation).toBe(2)
	} finally {
		close()
	}
})

it("reads the same session details alone and with the session, also when their row is missing", () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeSessionStore(sql)
		store.initSession({
			sessionId: "sess_details",
			tenantId: "t_1",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "gpt-4o-mini",
		})
		const details = {
			title: "Release notes",
			metadata_json: '{"team":"docs"}',
			overrides_json: '{"system":"Be brief."}',
			resources_json: '[{"type":"file"}]',
			system_context_json: '{"skills":[]}',
			runtime_json: '{"harness":"pi"}',
			archived: true,
			archived_at: 1700,
			deleted: true,
			initial_messages_remaining: 2,
			model_spend_limit_json: '{"limit":5}',
			open_model_request_id: "req_1",
			model_requests_started: 3,
			awaiting_ids_json: '["call_1"]',
			asked_calls: 4,
			interrupted: true,
		}
		store.patchDetails(details)
		expect(store.getDetails()).toEqual(details)
		expect(store.getSnapshot()?.details).toEqual(details)

		sql.exec("DELETE FROM session_details")
		const missing = {
			title: null,
			metadata_json: "{}",
			overrides_json: "{}",
			resources_json: "[]",
			system_context_json: "{}",
			runtime_json: null,
			archived: false,
			archived_at: null,
			deleted: false,
			initial_messages_remaining: 0,
			model_spend_limit_json: null,
			open_model_request_id: null,
			model_requests_started: 0,
			awaiting_ids_json: "[]",
			asked_calls: 0,
			interrupted: false,
		}
		expect(store.getDetails()).toEqual(missing)
		expect(store.getSnapshot()?.details).toEqual(missing)
	} finally {
		close()
	}
})
