import assert from "node:assert/strict"
import { AuditExportResponse, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
	AUDIT_CHRONOLOGICAL_PAGE_SIZE,
	AuditStore,
	auditSavedChange,
	computeAuditContentHash,
	computeAuditHeadHash,
	makeWorkspaceAuditVerifier,
} from "../src/Audit/AuditStore.ts"
import type { AuditChronologicalPage } from "../src/Audit/AuditStore.ts"
import { makeAlarmJobs } from "../src/Sqlite/AlarmJobs.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantClientService } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { applyMigrations } from "../src/Sqlite/Migrations.ts"
import { TENANT_MIGRATIONS } from "../src/Tenant/TenantMigrations.ts"
import { TenantAuditStore, TenantUsageStore } from "../src/Tenant/TenantDataStores.ts"
import { MAX_KEPT_RUN_ANSWER_BYTES } from "../src/Tenant/TenantRunIndex.ts"
import {
	AUDIT_RECORD_RETENTION_MS,
	BUDGET_SPEND_DEDUP_RETENTION_MS,
	IDEMPOTENCY_KEY_RETENTION_MS,
	LISTING_TOMBSTONE_RETENTION_MS,
	TENANT_RETENTION_CONTINUATION_DELAY_MS,
	TENANT_RETENTION_INTERVAL_MS,
	TENANT_RETENTION_PRUNE_BATCH,
	TENANT_STORAGE_COUNT_JOB_KIND,
	USAGE_DAILY_RETENTION_DAYS,
	USAGE_LEDGER_RETENTION_DAYS,
	WEBHOOK_OUTCOME_DEDUP_RETENTION_MS,
	WEBHOOK_SUBSCRIPTION_HISTORY_RETENTION_MS,
	armTenantRetentionAlarm,
	armTenantStorageCount,
	makeTenantStore,
	parseTenantApiKey,
	runTenantAlarmJobs,
} from "../src/Tenant/TenantStore.ts"
import { UsageStore } from "../src/Usage/UsageStore.ts"
import { sha256Hex } from "../src/Sha256Hex.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("TenantDO SQLite store", () => {
	it("parses tenant-routed API keys and verifies active/revoked/expired keys", async () => {
		expect(parseTenantApiKey("cfk_ws_acme.secretvalue1234567890")).toEqual({
			tenantId: "ws_acme",
			secret: "secretvalue1234567890",
			prefix: "cfk_ws_acme.secretva",
		})
		expect(parseTenantApiKey("invalid_key")).toBeNull()
		expect(parseTenantApiKey("cfk_ws.short")).toBeNull()

		const { sql, close } = makeTestDoSql()
		let clock = 10_000
		try {
			const store = makeTenantStore(sql, () => clock)
			const raw = "cfk_ws_acme.supersecretkeyvalue123456"
			const parsed = parseTenantApiKey(raw)!
			const hash = await sha256Hex(raw)
			store.createApiKey({
				id: "key_1",
				prefix: parsed.prefix,
				keyHash: hash,
				name: "CI Key",
				expiresAt: 20_000,
			})

			const verified = store.verifyApiKeyHash(hash)
			expect(verified).toMatchObject({ id: "key_1", name: "CI Key", lastUsedAt: null })
			expect(
				Array.from(sql.exec("SELECT last_used_at FROM api_keys WHERE id = ?", "key_1")),
			).toEqual([{ last_used_at: null }])

			clock = 20_001
			expect(store.verifyApiKeyHash(hash)).toBeNull()

			clock = 15_000
			expect(store.revokeApiKey("key_1")).toBe(true)
			expect(store.verifyApiKeyHash(hash)).toBeNull()
		} finally {
			close()
		}
	})

	it("manages versioned agents, environments, paginated session listings, and audit chain records", () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1_000_000
		try {
			const store = makeTenantStore(sql, () => clock)
			const createdEnv = store.createEnvironmentV2({
				id: "env_default_ws_acme",
				workspace_id: "ws_acme",
				name: "Default",
				description: null,
				config_json: JSON.stringify({ networking: { type: "limited" } }),
				metadata_json: "{}",
			})
			expect(createdEnv.status).toBe("created")
			const defaultEnv = store.getEnvironmentV2("env_default_ws_acme")
			expect(defaultEnv?.id).toBe("env_default_ws_acme")

			const baseAgentInput = {
				id: "agnt_1",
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
			} as const
			const v1 = store.createAgentV2({
				...baseAgentInput,
				workspace_id: "ws_acme",
				version_id: "agver_1",
				name: "Coder",
				system: "v1",
			})
			expect(v1.status).toBe("created")
			clock += 100
			const v2 = store.updateAgentV2({
				...baseAgentInput,
				expected_version: 1,
				version_id: "agver_2",
				name: "Coder v2",
				system: "v2",
			})
			expect(v2.status).toBe("ok")
			expect(store.getAgentVersionV2("agnt_1", 1)?.system).toBe("v1")
			expect(store.getAgentVersionV2("agnt_1", 2)?.system).toBe("v2")

			const makeListingRow = (
				id: string,
				createdAt: number,
				status: string,
				statusSeq: number,
			) => ({
				kind: "session",
				id,
				workspace_id: "ws_acme",
				created_at: createdAt,
				agent_id: "agnt_1",
				status: 0,
				resource_created_at: createdAt,
				resource_name_search: null,
				resource_name_version: null,
				session_agent_version: 2,
				session_title_search: null,
				file_name_search: null,
				file_session_id: null,
				deployment_id: null,
				run_trigger: null,
				run_has_error: null,
				run_status: null,
				session_status: status,
				session_status_seq: statusSeq,
				session_requires_action: 0,
			})
			for (let i = 0; i < 5; i += 1) {
				clock += 10
				store.recordListingRows([makeListingRow(`sess_${i}`, clock, "idle", 1)], [])
			}
			const listFilter = {
				kind: "session",
				workspace_id: "ws_acme",
				include_archived: false,
				agent_id: "agnt_1",
				order: "desc" as const,
			}
			const page1 = store.pageListingRows(listFilter, undefined, 3)
			expect(page1.map((s) => s.id)).toEqual(["sess_4", "sess_3", "sess_2"])
			const page2 = store.pageListingRows(listFilter, page1.at(-1), 3)
			expect(page2.map((s) => s.id)).toEqual(["sess_1", "sess_0"])

			// Newer session_status_seq advances status; stale lower seq is ignored.
			store.recordListingRows([makeListingRow("sess_2", clock, "running", 3)], [])
			store.recordListingRows([makeListingRow("sess_2", clock, "idle", 2)], [])
			const running = store.pageListingRows({ ...listFilter, statuses: ["running"] }, undefined, 10)
			expect(running.map((s) => s.id)).toEqual(["sess_2"])

			// Hash-chained audit records paginate newest-first.
			store.insertAuditChainRow({
				id: "aud_1",
				workspace_id: "ws_acme",
				sequence: 1,
				action: "session.create",
				actor_id: "key_1",
				resource_id: "sess_0",
				detail_json: "{}",
				previous_head_hash: "",
				content_hash: "c1",
				head_hash: "h1",
				redaction_target_record_id: "",
				redaction_original_hash: "",
				redaction_replacement_hash: "",
				occurred_at_ms: clock,
			})
			store.insertAuditChainRow({
				id: "aud_2",
				workspace_id: "ws_acme",
				sequence: 2,
				action: "session.create",
				actor_id: "key_1",
				resource_id: "sess_4",
				detail_json: "{}",
				previous_head_hash: "h1",
				content_hash: "c2",
				head_hash: "h2",
				redaction_target_record_id: "",
				redaction_original_hash: "",
				redaction_replacement_hash: "",
				occurred_at_ms: clock + 100,
			})
			expect(store.listAuditChainRows("ws_acme").records.map((r) => r.id)).toEqual([
				"aud_2",
				"aud_1",
			])
		} finally {
			close()
		}
	})

	it("guards a request of unknown price only under a blocking budget priced in money, and blocks once a token budget is spent", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 12, 0, 0)
		const scope = (session_id: string) => ({
			workspace_id: "ws_tok",
			agent_id: "agnt_1",
			session_id,
			now_ms: at,
		})
		const store = makeTenantStore(sql, () => at)
		const budget = (session: string, metric: "total_tokens" | "total_spend_micro_usd") =>
			store.createWorkspaceBudget({
				id: `bdg_${session}`,
				workspace_id: "ws_tok",
				name: session,
				scope_kind: "session",
				scope_resource_id: session,
				metric,
				window_kind: "lifetime",
				soft_limit: 10,
				hard_limit: 20,
				action: "block",
				period_key: "lifetime",
				now_ms: at,
			}).ok
		const settle = (id: string, tokens: number) =>
			store.recordUsageSettlement({
				id,
				workspace_id: "ws_tok",
				session_id: "sess_tokens",
				agent_id: "agnt_1",
				model: "fake/fake-1",
				input_tokens: tokens,
				output_tokens: 0,
				total_tokens: tokens,
				cost_micro_usd: 0,
				occurred_at_ms: at,
			})
		try {
			expect(budget("sess_tokens", "total_tokens")).toBe(true)
			expect(budget("sess_money", "total_spend_micro_usd")).toBe(true)
			expect(store.workspaceBudgetAdmission(scope("sess_money"))).toBe("guarded")
			settle("req_1", 15)
			expect(store.workspaceBudgetAdmission(scope("sess_tokens"))).toBe("open")
			settle("req_2", 5)
			expect(store.workspaceBudgetAdmission(scope("sess_tokens"))).toBe("blocked")
		} finally {
			close()
		}
	})

	it("handles 50 concurrent workspace budget spend settlements idempotently and flags 2x runaway", () => {
		const { sql, close } = makeTestDoSql()
		const baseNow = Date.UTC(2026, 11, 11, 12, 0, 0)
		const scope = {
			workspace_id: "ws_fanin",
			agent_id: "agnt_1",
			session_id: "sess_fan_0",
			now_ms: baseNow,
		}
		try {
			const store = makeTenantStore(sql, () => baseNow)
			expect(
				store.createWorkspaceBudget({
					id: "bdg_workspace",
					workspace_id: "ws_fanin",
					name: "Daily workspace spend",
					scope_kind: "workspace",
					scope_resource_id: "",
					metric: "total_spend_micro_usd",
					window_kind: "daily",
					soft_limit: 500,
					hard_limit: 1000,
					action: "block",
					period_key: "2026-12-11",
					now_ms: baseNow,
				}).ok,
			).toBe(true)

			const settle = (
				offset: number,
				count: number,
				cost: number,
				inTok: number,
				outTok: number,
				at: number,
			) =>
				Array.from({ length: count }, (_, i) => {
					const idx = offset + i
					const debited = store.recordUsageSettlement({
						id: `req_${idx}`,
						workspace_id: "ws_fanin",
						session_id: `sess_fan_${idx}`,
						agent_id: "agnt_1",
						model: "anthropic/claude-sonnet-4-5",
						input_tokens: inTok,
						output_tokens: outTok,
						total_tokens: inTok + outTok,
						cost_micro_usd: cost,
						occurred_at_ms: at + i,
					})
					return debited.recorded_budget_ids.length > 0
				})

			expect(settle(0, 25, 30, 100, 50, baseNow + 10).every(Boolean)).toBe(true)
			expect(store.workspaceBudgetAdmission(scope)).toBe("guarded")
			expect(settle(0, 25, 30, 100, 50, baseNow + 50).some(Boolean)).toBe(false)
			expect(settle(25, 25, 60, 200, 100, baseNow + 100).every(Boolean)).toBe(true)
			expect(store.listUsageLedgerRows({ workspace_id: "ws_fanin" }).totals).toEqual({
				requests: 50,
				unpriced_requests: 0,
				input_tokens: 7500,
				output_tokens: 3750,
				total_tokens: 11_250,
				cost_micro_usd: 2250,
			})
			expect(store.workspaceBudgetAdmission(scope)).toBe("blocked")
			expect(store.isRunawayOverWorkspaceBudget(scope)).toBe(true)
		} finally {
			close()
		}
	})

	it("keeps the automation run a usage row came from and filters usage by automation", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 12, 0, 0)
		const row = (id: string, session_id: string, automation_id: string) => ({
			id,
			workspace_id: "ws_runs",
			session_id,
			agent_id: session_id === "" ? "" : "agnt_1",
			...(automation_id === "" ? {} : { automation_id, automation_run_id: `arun_${id}` }),
			model: "lab/small",
			input_tokens: 8,
			output_tokens: 3,
			total_tokens: 11,
			cost_micro_usd: 2500,
			occurred_at_ms: at,
		})
		try {
			const store = makeTenantStore(sql, () => at)
			store.recordUsageSettlement(row("req_session", "sesn_1", ""))
			store.recordUsageSettlement(row("req_run_a", "", "auto_a"))
			store.recordUsageSettlement(row("req_run_b", "", "auto_b"))
			expect(store.listUsageLedgerRows({ workspace_id: "ws_runs" }).totals.requests).toBe(3)
			const ofA = store.listUsageLedgerRows({ workspace_id: "ws_runs", automation_id: "auto_a" })
			expect(ofA.totals).toMatchObject({ requests: 1, cost_micro_usd: 2500 })
			expect(ofA.entries).toMatchObject([
				{
					id: "req_run_a",
					session_id: "",
					automation_id: "auto_a",
					automation_run_id: "arun_req_run_a",
				},
			])
			expect(
				store.listUsageLedgerRows({ workspace_id: "ws_runs", session_id: "sesn_1" }).entries,
			).toMatchObject([{ id: "req_session", automation_id: "", automation_run_id: "" }])
			expect(
				store.aggregateUsageLedgerSeries(
					{ workspace_id: "ws_runs", automation_id: "auto_b" },
					"day",
				).totals.requests,
			).toBe(1)
		} finally {
			close()
		}
	})

	it("rolls usage up by day, groups it, and keeps totals after raw rows are pruned", () => {
		const { sql, close } = makeTestDoSql()
		const DAY = 86_400_000
		const today = Date.UTC(2026, 11, 11)
		let nowMs = today + 12 * 3_600_000
		const row = (id: string, at: number, agent_id: string, model: string, session_id: string) => ({
			id,
			workspace_id: "ws_roll",
			actor: id === "r3" ? "alice" : id === "r4" ? "bob" : null,
			session_id,
			agent_id,
			model,
			input_tokens: 10,
			output_tokens: 5,
			total_tokens: 15,
			cost_micro_usd: model === "lab/large" ? 900 : 100,
			occurred_at_ms: at,
		})
		try {
			const store = makeTenantStore(sql, () => nowMs)
			store.recordUsageSettlement(row("r1", today - DAY + 1000, "agnt_a", "lab/small", "sesn_1"))
			store.recordUsageSettlement(row("r2", today - DAY + 2000, "agnt_a", "lab/large", "sesn_1"))
			store.recordUsageSettlement(row("r3", today + 1000, "agnt_b", "lab/small", "sesn_2"))
			store.recordUsageSettlement(
				row("r4", today + 10 * 3_600_000, "agnt_b", "lab/small", "sesn_2"),
			)
			store.recordUsageSettlement(
				row("r4", today + 10 * 3_600_000, "agnt_b", "lab/small", "sesn_2"),
			)
			expect([
				...sql.exec("SELECT COUNT(*) AS n, SUM(requests) AS r FROM usage_day_totals"),
			]).toEqual([{ n: 3, r: 4 }])

			const byActor = (from_ms?: number) =>
				store.listUsageLedgerRows(
					{ workspace_id: "ws_roll", ...(from_ms === undefined ? {} : { from_ms }) },
					{ group_by: "actor" },
				).groups
			const actors = byActor()
			expect(actors).toMatchObject([
				{ key: "", requests: 2, cost_micro_usd: 1000 },
				{ key: "alice", requests: 1, cost_micro_usd: 100 },
				{ key: "bob", requests: 1, cost_micro_usd: 100 },
			])
			expect(byActor(today + 2000)).toMatchObject([{ key: "bob", requests: 1 }])
			const all = store.listUsageLedgerRows({ workspace_id: "ws_roll" }, { group_by: "agent" })
			expect(all.totals).toMatchObject({ requests: 4, cost_micro_usd: 1200, total_tokens: 60 })
			expect(all.groups).toEqual([
				{
					key: "agnt_a",
					requests: 2,
					unpriced_requests: 0,
					input_tokens: 20,
					output_tokens: 10,
					total_tokens: 30,
					cost_micro_usd: 1000,
				},
				{
					key: "agnt_b",
					requests: 2,
					unpriced_requests: 0,
					input_tokens: 20,
					output_tokens: 10,
					total_tokens: 30,
					cost_micro_usd: 200,
				},
			])
			expect(
				store
					.listUsageLedgerRows({ workspace_id: "ws_roll" }, { group_by: "model" })
					.groups?.map((group) => [group.key, group.requests]),
			).toEqual([
				["lab/large", 1],
				["lab/small", 3],
			])
			expect(
				store
					.listUsageLedgerRows(
						{ workspace_id: "ws_roll", agent_id: "agnt_b" },
						{ group_by: "session" },
					)
					.groups?.map((group) => [group.key, group.requests]),
			).toEqual([["sesn_2", 2]])

			// A range that cuts through both days counts only the rows inside it.
			const partial = store.listUsageLedgerRows({
				workspace_id: "ws_roll",
				from_ms: today - DAY + 1500,
				to_ms: today + 3_600_000,
			})
			expect(partial.totals).toMatchObject({ requests: 2, cost_micro_usd: 1000 })
			expect(partial.entries.map((entry) => entry.id)).toEqual(["r3", "r2"])
			const withinOneDay = store.listUsageLedgerRows({
				workspace_id: "ws_roll",
				from_ms: today + 500,
				to_ms: today + 2000,
			})
			expect(withinOneDay.totals.requests).toBe(1)
			const wholeDays = store.aggregateUsageLedgerSeries(
				{ workspace_id: "ws_roll", from_ms: today - DAY, to_ms: today + DAY - 1 },
				"day",
			)
			expect(wholeDays.buckets.map((bucket) => [bucket.bucket_start_ms, bucket.requests])).toEqual([
				[today - DAY, 2],
				[today, 2],
			])
			expect(
				store.aggregateUsageLedgerSeries({ workspace_id: "ws_roll" }, "hour").buckets,
			).toHaveLength(3)

			// Past the raw retention window the rows go and the daily totals stay.
			nowMs = today + (USAGE_LEDGER_RETENTION_DAYS + 1) * DAY
			const report = store.pruneExpiredRetentionData(nowMs)
			expect(report.usage_ledger_pruned).toBe(4)
			expect(report.usage_daily_pruned).toBe(0)
			expect(report.has_retained_data).toBe(true)
			const pruned = store.listUsageLedgerRows({ workspace_id: "ws_roll" }, { group_by: "agent" })
			expect(pruned.entries).toEqual([])
			expect(pruned.totals).toEqual(all.totals)
			expect(pruned.groups).toEqual(all.groups)
			expect(byActor()).toEqual(actors)
			// A range edge inside a pruned day widens to the whole day.
			expect(
				store.listUsageLedgerRows({
					workspace_id: "ws_roll",
					from_ms: today - DAY + 1500,
					to_ms: today + 3_600_000,
				}).totals.requests,
			).toBe(4)
			expect(
				store.listUsageLedgerRows({
					workspace_id: "ws_roll",
					from_ms: today + 500,
					to_ms: today + 2000,
				}).totals.requests,
			).toBe(2)

			nowMs = today + (USAGE_DAILY_RETENTION_DAYS + 1) * DAY
			expect(store.pruneExpiredRetentionData(nowMs)).toMatchObject({
				usage_daily_pruned: 3,
				usage_actor_daily_pruned: 2,
			})
			expect(byActor()).toEqual([])
			expect(store.listUsageLedgerRows({ workspace_id: "ws_roll" }).totals.requests).toBe(0)
		} finally {
			close()
		}
	})

	it("answers one person's usage from whole days and partial days, and after the raw rows are gone", () => {
		const { sql, close } = makeTestDoSql()
		const DAY = 86_400_000
		const today = Date.UTC(2026, 11, 11)
		let nowMs = today + DAY / 2
		try {
			const store = makeTenantStore(sql, () => nowMs)
			const spend = (
				id: string,
				at: number,
				actor: string | null,
				agent_id: string,
				cost_micro_usd: number,
			) =>
				store.recordUsageSettlement({
					id,
					workspace_id: "ws_people",
					session_id: "sesn_1",
					agent_id,
					actor,
					model: "lab/small",
					input_tokens: 10,
					output_tokens: 5,
					total_tokens: 15,
					cost_micro_usd,
					occurred_at_ms: at,
				})
			spend("r1", today - DAY + 1000, "alice", "agnt_a", 1)
			spend("r2", today - DAY + 5000, "alice", "agnt_b", 10)
			spend("r3", today - DAY + 5000, "bob", "agnt_a", 100)
			spend("r4", today + 1000, "alice", "agnt_a", 1000)
			spend("r5", today + 1000, null, "agnt_a", 10_000)
			store.recordTimeUsage({
				id: "t1",
				workspace_id: "ws_people",
				session_id: "sesn_1",
				agent_id: "agnt_a",
				meter: "agent",
				duration_ms: 500,
				occurred_at_ms: today + 1000,
			})
			const scope = { workspace_id: "ws_people" }
			const alice = store.listActorUsageRows("alice", scope, { group_by: "agent", limit: 2 })
			expect(alice.totals).toMatchObject({ requests: 3, cost_micro_usd: 1011 })
			expect(alice.groups?.map(({ key, cost_micro_usd }) => [key, cost_micro_usd])).toEqual([
				["agnt_a", 1001],
				["agnt_b", 10],
			])
			expect(alice.entries.map(({ id }) => id)).toEqual(["r4", "r2"])
			expect(alice.next_page).toBe(`${today - DAY + 5000}:r2`)
			expect(alice).toMatchObject({ machine_ms: 0, agent_ms: 0, storage: null })
			expect(
				store.listActorUsageRows("alice", { ...scope, agent_id: "agnt_b" }).totals.cost_micro_usd,
			).toBe(10)
			// Starts inside the first day, so that day is read from its rows.
			expect(
				store.listActorUsageRows("alice", { ...scope, from_ms: today - DAY + 2000 }).totals
					.cost_micro_usd,
			).toBe(1010)
			expect(store.listActorUsageRows("carol", scope).totals.requests).toBe(0)
			// r5 names no person, as every row from before people were recorded: only the grouping shows it.
			expect(
				store
					.listUsageLedgerRows(scope, { group_by: "actor" })
					.groups?.map(({ key, cost_micro_usd }) => [key, cost_micro_usd]),
			).toEqual([
				["", 10_000],
				["alice", 1011],
				["bob", 100],
			])

			nowMs = today + (USAGE_LEDGER_RETENTION_DAYS + 1) * DAY
			store.pruneExpiredRetentionData(nowMs)
			const later = store.listActorUsageRows("alice", scope, { group_by: "agent" })
			expect(later.entries).toEqual([])
			expect(later.totals).toEqual(alice.totals)
			expect(later.groups).toEqual(alice.groups)
		} finally {
			close()
		}
	})

	it("answers the usage of the named sessions, however many dearer ones the workspace has", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11)
		try {
			const store = makeTenantStore(sql, () => at + 1)
			const spend = (session_id: string, cost_micro_usd: number) =>
				store.recordUsageSettlement({
					id: `req_${session_id}`,
					workspace_id: "ws_named",
					session_id,
					agent_id: "agnt_a",
					model: "lab/small",
					input_tokens: 10,
					output_tokens: 5,
					total_tokens: 15,
					cost_micro_usd,
					occurred_at_ms: at,
				})
			for (let other = 0; other < 100; other++) {
				spend(`sesn_other_${other}`, 9000)
			}
			spend("sesn_a", 7)
			spend("sesn_b", 5)
			for (const range of [{}, { from_ms: at }]) {
				const named = store.listUsageLedgerRows(
					{ workspace_id: "ws_named", session_ids: ["sesn_a", "sesn_b", "sesn_none"], ...range },
					{ group_by: "session" },
				)
				expect(named.totals.cost_micro_usd).toBe(12)
				expect(named.groups?.map(({ key, cost_micro_usd }) => [key, cost_micro_usd])).toEqual([
					["sesn_a", 7],
					["sesn_b", 5],
				])
				expect(named).not.toHaveProperty("groups_truncated")
				const all = store.listUsageLedgerRows(
					{ workspace_id: "ws_named", ...range },
					{ group_by: "session" },
				)
				expect([all.groups?.length, all.groups_truncated]).toEqual([100, true])
			}
			// Without names the answer stops at its limit; named sessions are all answered.
			const groups = (filter: { readonly session_ids?: ReadonlyArray<string> }) =>
				store.listUsageLedgerRows({ workspace_id: "ws_named", ...filter }, { group_by: "session" })
					.groups
			const everyone = Array.from({ length: 100 }, (_, other) => `sesn_other_${other}`)
			expect(groups({})).toHaveLength(100)
			expect(groups({ session_ids: [...everyone, "sesn_a", "sesn_b"] })).toHaveLength(102)
		} finally {
			close()
		}
	})

	it("counts requests of unknown price apart from the known cost, in totals, entries, groups and series, before and after the raw rows are pruned", () => {
		const { sql, close } = makeTestDoSql()
		const DAY = 86_400_000
		const today = Date.UTC(2026, 11, 11)
		let nowMs = today + 12 * 3_600_000
		const request = (id: string, unpriced: boolean) => ({
			id,
			workspace_id: "ws_unpriced",
			session_id: "sesn_1",
			agent_id: "agnt_a",
			model: unpriced ? "custom/fake-1" : "lab/small",
			input_tokens: 10,
			output_tokens: 5,
			total_tokens: 15,
			cost_micro_usd: unpriced ? 0 : 700,
			...(unpriced ? { unpriced: true } : {}),
			occurred_at_ms: today + 1000,
		})
		try {
			const store = makeTenantStore(sql, () => nowMs)
			store.recordUsageSettlement(request("priced", false))
			store.recordUsageSettlement(request("unknown", true))
			store.recordUsageSettlement(request("unknown", true))
			const counted = { requests: 2, unpriced_requests: 1, cost_micro_usd: 700 }

			const listed = store.listUsageLedgerRows(
				{ workspace_id: "ws_unpriced" },
				{ group_by: "model" },
			)
			expect(listed.totals).toMatchObject(counted)
			expect(listed.entries.map((entry) => [entry.id, entry.unpriced])).toEqual(
				expect.arrayContaining([
					["priced", false],
					["unknown", true],
				]),
			)
			expect(listed.groups?.map((group) => [group.key, group.unpriced_requests])).toEqual(
				expect.arrayContaining([
					["custom/fake-1", 1],
					["lab/small", 0],
				]),
			)
			for (const granularity of ["hour", "day"] as const) {
				const series = store.aggregateUsageLedgerSeries(
					{ workspace_id: "ws_unpriced" },
					granularity,
				)
				expect([granularity, series.totals]).toMatchObject([granularity, counted])
				expect([granularity, series.buckets]).toMatchObject([granularity, [counted]])
			}

			nowMs = today + (USAGE_LEDGER_RETENTION_DAYS + 1) * DAY
			expect(store.pruneExpiredRetentionData(nowMs).usage_ledger_pruned).toBe(2)
			expect(store.listUsageLedgerRows({ workspace_id: "ws_unpriced" }).totals).toMatchObject(
				counted,
			)
		} finally {
			close()
		}
	})

	it("drops a workspace's usage from the ledger and the rollup", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 12, 0, 0)
		const row = (id: string, workspace_id: string, session_id: string) => ({
			id,
			workspace_id,
			session_id,
			agent_id: "agnt_1",
			model: "lab/small",
			input_tokens: 1,
			output_tokens: 1,
			total_tokens: 2,
			cost_micro_usd: 10,
			occurred_at_ms: at,
		})
		try {
			const store = makeTenantStore(sql, () => at)
			store.recordUsageSettlement(row("a", "ws_1", "sesn_1"))
			store.recordUsageSettlement(row("b", "ws_1", "sesn_2"))
			store.recordUsageSettlement(row("c", "ws_2", "sesn_3"))
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1" }).totals.requests).toBe(2)
			expect(store.listUsageLedgerRows({ workspace_id: "ws_2" }).totals.requests).toBe(1)
			store.eraseWorkspaceRecords("ws_1")
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1" }).totals.requests).toBe(0)
		} finally {
			close()
		}
	})

	it("sums machine and agent time once per event under the usage filters, and drops it with the workspace", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 12, 0, 0)
		const time = (id: string, workspace_id: string, session_id: string, duration_ms: number) => ({
			id,
			workspace_id,
			session_id,
			agent_id: "agnt_1",
			meter: "machine" as const,
			duration_ms,
			occurred_at_ms: at,
		})
		try {
			const store = makeTenantStore(sql, () => at)
			store.recordTimeUsage(time("evt_a", "ws_1", "sesn_1", 1004))
			store.recordTimeUsage(time("evt_a", "ws_1", "sesn_1", 1004))
			store.recordTimeUsage(time("evt_b", "ws_1", "sesn_2", 500))
			store.recordTimeUsage(time("evt_c", "ws_2", "sesn_3", 7))
			store.recordTimeUsage({ ...time("evt_d", "ws_1", "sesn_1", 3000), meter: "agent" })
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1" })).toMatchObject({
				machine_ms: 1504,
				agent_ms: 3000,
			})
			store.recordUsageSettlement({
				id: "req_1",
				workspace_id: "ws_1",
				session_id: "sesn_9",
				agent_id: "agnt_1",
				model: "m",
				input_tokens: 1,
				output_tokens: 1,
				total_tokens: 2,
				cost_micro_usd: 9,
				occurred_at_ms: at,
			})
			store.recordTimeUsage({
				...time("evt_e", "ws_1", "sesn_9", 40),
				occurred_at_ms: at + 3_600_000,
			})
			const hours = store.aggregateUsageLedgerSeries({ workspace_id: "ws_1" }, "hour")
			expect(
				hours.buckets.map((bucket) => [
					bucket.bucket_start_ms,
					bucket.requests,
					bucket.machine_ms,
					bucket.agent_ms,
				]),
			).toEqual([
				[at, 1, 1504, 3000],
				[at + 3_600_000, 0, 40, 0],
			])
			expect([hours.totals.requests, hours.machine_ms, hours.agent_ms]).toEqual([1, 1544, 3000])
			expect(
				store.aggregateUsageLedgerSeries({ workspace_id: "ws_1", session_id: "sesn_2" }, "day")
					.machine_ms,
			).toBe(500)
			expect(
				store.listUsageLedgerRows({ workspace_id: "ws_1", session_id: "sesn_1" }).machine_ms,
			).toBe(1004)
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1", to_ms: at - 1 }).machine_ms).toBe(0)
			expect(store.listUsageLedgerRows({ workspace_id: "ws_2" }).machine_ms).toBe(7)
			store.eraseWorkspaceRecords("ws_1")
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1" }).machine_ms).toBe(0)
		} finally {
			close()
		}
	})

	it("reads machine and agent time of whole days from the daily totals, and of partial days from their rows", () => {
		const { sql, close } = makeTestDoSql()
		const DAY = 86_400_000
		const today = Date.UTC(2026, 11, 11)
		let nowMs = today + 12 * 3_600_000
		const insert = (meter: "machine" | "agent", id: string, at: number, ms: number) =>
			sql.exec(
				`INSERT INTO ${meter}_usage (id, workspace_id, session_id, agent_id, duration_ms, occurred_at_ms)
				VALUES (?, 'ws_1', 'sesn_1', 'agnt_1', ?, ?) ON CONFLICT (id) DO NOTHING`,
				id,
				ms,
				at,
			)
		try {
			applyMigrations(
				sql,
				TENANT_MIGRATIONS.filter(({ version }) => version < 70),
			)
			insert("machine", "before", today - DAY + 1000, 100)
			insert("agent", "before", today - DAY + 2000, 1000)
			const store = makeTenantStore(sql, () => nowMs)
			const time = (
				range: { readonly from_ms?: number; readonly to_ms?: number } = {},
				session_id = "sesn_1",
			) => {
				const filter = { workspace_id: "ws_1", session_id, ...range }
				const { machine_ms, agent_ms } = store.listUsageLedgerRows(filter)
				const days = store.aggregateUsageLedgerSeries(filter, "day")
				expect([days.machine_ms, days.agent_ms]).toEqual([machine_ms, agent_ms])
				return [machine_ms, agent_ms]
			}
			expect(time()).toEqual([100, 1000])
			// An older release writes only the row itself.
			insert("machine", "older", today - DAY + 3000, 20)
			insert("machine", "older", today - DAY + 3000, 20)
			const entry = {
				workspace_id: "ws_1",
				session_id: "sesn_1",
				agent_id: "agnt_1",
				duration_ms: 3,
				occurred_at_ms: today + 3_600_000,
			}
			store.recordTimeUsage({ ...entry, id: "new", meter: "machine" })
			store.recordTimeUsage({ ...entry, id: "new", meter: "machine" })
			store.recordTimeUsage({ ...entry, id: "new", meter: "agent" })
			expect(time()).toEqual([123, 1003])
			expect(time({}, "sesn_2")).toEqual([0, 0])
			expect(time({ from_ms: today - DAY + 1500, to_ms: today + 1000 })).toEqual([20, 1000])
			expect(time({ from_ms: today - DAY + 500, to_ms: today - DAY + 1500 })).toEqual([100, 0])
			expect(time({ from_ms: today - DAY, to_ms: today - 1 })).toEqual([120, 1000])
			// The rows that hold time have no model, and are no group of the usage by model.
			const byModel = () =>
				store
					.listUsageLedgerRows({ workspace_id: "ws_1" }, { group_by: "model" })
					.groups?.map((group) => [group.key, group.requests])
			expect(byModel()).toEqual([])
			store.recordUsageSettlement({
				id: "req_1",
				workspace_id: "ws_1",
				session_id: "sesn_1",
				agent_id: "agnt_1",
				model: "lab/small",
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				cost_micro_usd: 100,
				occurred_at_ms: today + 1000,
			})
			expect(byModel()).toEqual([["lab/small", 1]])
			expect(time()).toEqual([123, 1003])

			nowMs = today + (USAGE_LEDGER_RETENTION_DAYS + 1) * DAY
			store.pruneExpiredRetentionData(nowMs)
			expect([...sql.exec("SELECT id FROM machine_usage")]).toEqual([])
			expect(time()).toEqual([123, 1003])
			store.eraseWorkspaceRecords("ws_1")
			expect(time()).toEqual([0, 0])
		} finally {
			close()
		}
	})

	it("keeps old writes quiet and confirms only the pending resource event that was sent", () => {
		const { sql, close } = makeTestDoSql()
		try {
			applyMigrations(
				sql,
				TENANT_MIGRATIONS.filter(({ version }) => version < 74),
			)
			const oldWrite = (id: string) => {
				sql.exec(
					"INSERT INTO files_v2 (id, workspace_id, status, filename, filename_search, content_type, size, sha256, created_at, updated_at) VALUES (?, 'ws_1', 'ready', 'a', 'a', 'text/plain', 1, '', 1, 1)",
					id,
				)
				sql.exec(
					"INSERT INTO artifacts_v2 (id, workspace_id, status, version, name, name_search, manifest, capabilities, made_from, creation_request, version_request, created_at, updated_at) VALUES (?, 'ws_1', 'active', 2, 'a', 'a', '', '', '', 'first', 'second', 1, 2)",
					id,
				)
			}
			oldWrite("before")
			const store = makeTenantStore(sql, () => 3)
			oldWrite("after")
			for (const id of ["before", "after"]) {
				expect(store.getFile(id)?.pending_creation_origin).toBeUndefined()
				expect(store.getArtifactV2(id)?.pending_creation).toBeUndefined()
				expect(store.getArtifactV2(id)?.pending_version_at).toBeUndefined()
			}
			const id = "art_1"
			const workspace_id = "ws_1"
			const reserved = store.reserveArtifactV2({ id, workspace_id })
			assert(reserved.status === "reserved")
			const contents = {
				id,
				manifest: "{}",
				capabilities: "{}",
				made_from: "{}",
				file_count: 1,
				total_bytes: 1,
			}
			store.createArtifactV2({
				...contents,
				workspace_id,
				name: "Report",
				reservation: reserved.reservation,
				creation_request: "first",
				pending_creation: true,
			})
			const append = (version: number) =>
				store.addArtifactVersionV2({
					...contents,
					expected_version: version - 1,
					version_request: String(version),
					publish_version: true,
					now_ms: version * 10,
				})
			expect(append(2).status).toBe("ok")
			expect(append(3).status).toBe("version_conflict")
			expect(store.getArtifactV2(id)).toMatchObject({ version: 2, pending_version_at: 20 })
			store.confirmResourceEvent(id, "artifact.version_added", 2)
			expect(append(3).status).toBe("ok")
			sql.exec("UPDATE artifacts_v2 SET updated_at = 40 WHERE id = ?", id)
			store.confirmResourceEvent(id, "artifact.version_added", 2)
			expect(store.getArtifactV2(id)).toMatchObject({
				pending_creation: true,
				pending_version_at: 30,
			})
			store.confirmResourceEvent(id, "artifact.created", 1)
			store.confirmResourceEvent(id, "artifact.created", 1)
			expect(store.getArtifactV2(id)?.pending_creation).toBeUndefined()
			expect(store.getArtifactV2(id)?.pending_version_at).toBe(30)
			store.confirmResourceEvent(id, "artifact.version_added", 3)
			expect(store.getArtifactV2(id)?.pending_version_at).toBeUndefined()
		} finally {
			close()
		}
	})

	it("announces an expired file until that succeeds, and not one that was deleted before", async () => {
		const { sql, close } = makeTestDoSql()
		const start = Date.UTC(2026, 11, 21)
		try {
			// v0.0.9 stored a lifetime without a job that ends it.
			applyMigrations(
				sql,
				TENANT_MIGRATIONS.filter(({ version }) => version < 69),
			)
			for (const id of ["file_expiring", "file_deleted"]) {
				sql.exec(
					"INSERT INTO files_v2 (id, workspace_id, status, filename, filename_search, content_type, size, sha256, created_at, updated_at, expires_in_seconds, expires_at) VALUES (?, 'ws_1', 'ready', 'a', 'a', 'text/plain', 1, '', ?, ?, 3600, ?)",
					id,
					start,
					start,
					start + 3_600_000,
				)
			}
			const alarms = makeAlarmJobs(sql, { setAlarm: () => undefined })
			makeTenantStore(sql, () => start).deleteFile("file_deleted")
			const announced: Array<string> = []
			for (const minute of [59, 60, 61, 62]) {
				const at = start + minute * 60_000
				await runTenantAlarmJobs(
					makeTenantStore(sql, () => at),
					alarms,
					at,
					{
						purge: async () => undefined,
						announceExpired: async ({ id, updated_at }) => {
							announced.push(`${id} ${(updated_at - start) / 60_000}`)
							if (announced.length === 1) {
								throw new Error("unavailable")
							}
						},
					},
				)
			}
			expect(announced).toEqual(["file_expiring 60", "file_expiring 60"])
			expect(alarms.list().filter(({ kind }) => kind === "file_expiry")).toEqual([])
		} finally {
			close()
		}
	})

	it("deletes within a day of its end a file that the previous release stored after the update", async () => {
		const { sql, close } = makeTestDoSql()
		const start = Date.UTC(2026, 11, 21)
		try {
			applyMigrations(sql, TENANT_MIGRATIONS)
			sql.exec(
				"INSERT INTO files_v2 (id, workspace_id, status, filename, filename_search, content_type, size, sha256, created_at, updated_at, expires_in_seconds, expires_at) VALUES ('file_late', 'ws_1', 'ready', 'a', 'a', 'text/plain', 1, '', ?, ?, 3600, ?)",
				start,
				start,
				start + 3_600_000,
			)
			const alarms = makeAlarmJobs(sql, { setAlarm: () => undefined })
			await armTenantStorageCount(sql, alarms, start)
			const announced: Array<string> = []
			for (const at of [start + 86_400_000, start + 86_460_000]) {
				await runTenantAlarmJobs(
					makeTenantStore(sql, () => at),
					alarms,
					at,
					{
						purge: async () => undefined,
						announceExpired: async ({ id }) => {
							announced.push(id)
						},
					},
				)
			}
			expect(announced).toEqual(["file_late"])
			expect(makeTenantStore(sql, () => start).getFile("file_late")?.status).toBe("deleted")
		} finally {
			close()
		}
	})

	it("purges the bytes of a file it refuses because its session is deleted", async () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 21)
		try {
			const store = makeTenantStore(sql, () => at)
			const workspace_id = "ws_cleanup"
			sql.exec(
				"INSERT INTO listing (kind, id, workspace_id, created_at, status) VALUES ('session', 'sess_gone', ?, ?, 2)",
				workspace_id,
				at,
			)
			const file = store.reserveFile({ id: "file_1", workspace_id })
			assert(file.status === "reserved")
			expect(
				store.createFile({
					id: "file_1",
					workspace_id,
					reservation: file.reservation,
					filename: "a",
					content_type: "text/plain",
					size: 1,
					sha256: "0".repeat(64),
					origin_session_id: "sess_gone",
					origin_turn: 1,
					origin_path: "a",
					expires_in_seconds: 0,
					internal: false,
					now_ms: at,
				}),
			).toEqual({ status: "session_deleted" })
			const purged: Array<string> = []
			await runTenantAlarmJobs(
				store,
				makeAlarmJobs(sql, { setAlarm: () => undefined }),
				at + 60_000,
				{
					purge: async (_, id) => {
						purged.push(id)
					},
				},
			)
			expect(purged).toEqual(["file_1"])
			expect(store.listFiles({ workspace_id }).data).toEqual([])
		} finally {
			close()
		}
	})

	it("stops announcing an expired file after about a day of failures, with the file deleted once", async () => {
		const { sql, close } = makeTestDoSql()
		const end = Date.UTC(2026, 11, 21)
		try {
			applyMigrations(sql, TENANT_MIGRATIONS)
			sql.exec(
				"INSERT INTO files_v2 (id, workspace_id, status, filename, filename_search, content_type, size, sha256, created_at, updated_at, expires_in_seconds, expires_at) VALUES ('file_a', 'ws_1', 'ready', 'a', 'a', 'text/plain', 1, '', ?, ?, 3600, ?)",
				end - 3_600_000,
				end - 3_600_000,
				end,
			)
			const alarms = makeAlarmJobs(sql, { setAlarm: () => undefined })
			makeTenantStore(sql, () => end).queueOverdueFiles(end)
			const announced: Array<number> = []
			let purges = 0
			const waiting = () => alarms.list().find(({ kind }) => kind === "file_expiry")
			for (let job = waiting(); job !== undefined; job = waiting()) {
				const at = job.dueAt
				await runTenantAlarmJobs(
					makeTenantStore(sql, () => at),
					alarms,
					at,
					{
						purge: async () => {
							purges += 1
						},
						announceExpired: async ({ updated_at }) => {
							announced.push(at - updated_at)
							throw new Error("unavailable")
						},
					},
				)
			}
			expect((announced.at(-1) ?? 0) / 3_600_000).toBeCloseTo(23.4, 1)
			expect(purges).toBe(1)
			expect(makeTenantStore(sql, () => end).getFile("file_a")).toMatchObject({
				status: "deleted",
				updated_at: end,
			})
		} finally {
			close()
		}
	})

	it("keeps byte cleanup through restart, owner failure and a lost confirmation", async () => {
		const { sql, close } = makeTestDoSql()
		let at = Date.UTC(2026, 11, 21)
		try {
			const current = () => makeTenantStore(sql, () => at)
			const alarms = () => makeAlarmJobs(sql, { setAlarm: () => undefined })
			const store = current()
			const workspace_id = "ws_cleanup"
			const file = store.reserveFile({ id: "file_1", workspace_id })
			assert(file.status === "reserved")
			store.createFile({
				id: "file_1",
				workspace_id,
				reservation: file.reservation,
				filename: "a",
				content_type: "text/plain",
				size: 1,
				sha256: "0".repeat(64),
				origin_session_id: "",
				origin_turn: 0,
				origin_path: "",
				expires_in_seconds: 0,
				internal: false,
				now_ms: at,
			})
			const artifact = store.reserveArtifactV2({ id: "art_1", workspace_id })
			assert(artifact.status === "reserved")
			store.createArtifactV2({
				id: "art_1",
				workspace_id,
				reservation: artifact.reservation,
				name: "Saved",
				manifest: "{}",
				capabilities: "{}",
				made_from: "{}",
				creation_request: "",
				file_count: 1,
				total_bytes: 1,
				now_ms: at,
			})
			store.deleteFile("file_1")
			store.deleteArtifactV2("art_1")
			const pending = () =>
				alarms()
					.list()
					.filter((job) => job.kind === "byte_purge")
			expect(pending()).toHaveLength(2)
			const bytes = new Set(["file_1", "art_1", "file_2"])
			const delivered: Array<string> = []
			expect(store.reserveFile({ id: "file_1", workspace_id }).status).toBe("already_exists")
			expect(store.reserveArtifactV2({ id: "art_1", workspace_id }).status).toBe("already_exists")
			sql.exec(
				"UPDATE alarm_jobs SET payload_json = ? WHERE kind = 'byte_purge'",
				JSON.stringify("ws_other"),
			)
			at += 60_000
			await runTenantAlarmJobs(current(), alarms(), at, {
				purge: async (kind) => {
					delivered.push(kind)
				},
			})
			expect(delivered).toEqual([])
			expect(pending()).toHaveLength(2)
			sql.exec(
				"UPDATE alarm_jobs SET payload_json = ? WHERE kind = 'byte_purge'",
				JSON.stringify(workspace_id),
			)
			for (const failure of ["unavailable", "lost", "none"]) {
				at += 60_000
				await runTenantAlarmJobs(current(), alarms(), at, {
					purge: async (kind, id) => {
						delivered.push(kind)
						if (failure !== "unavailable") {
							bytes.delete(id)
						}
						if (failure !== "none") {
							throw new Error(failure)
						}
					},
				})
				expect(bytes.size).toBe(failure === "unavailable" ? 3 : 1)
				expect(pending()).toHaveLength(failure === "none" ? 0 : 2)
			}
			expect([...bytes]).toEqual(["file_2"])
			expect(delivered.toSorted()).toEqual([
				"artifact",
				"artifact",
				"artifact",
				"file",
				"file",
				"file",
			])
			current().deleteFile("file_1")
			current().deleteArtifactV2("art_1")
			expect(pending()).toHaveLength(0)
		} finally {
			close()
		}
	})

	it("counts each workspace's stored bytes once a day from the alarm, resumes a pass cut short, and answers the latest count and each day's", async () => {
		const { sql, close } = makeTestDoSql()
		const day = 86_400_000
		const midnight = Date.UTC(2026, 11, 11)
		let at = midnight + 15 * 3_600_000
		try {
			const store = makeTenantStore(sql, () => at)
			const alarms = makeAlarmJobs(sql, { setAlarm: () => undefined, deleteAlarm: () => undefined })
			for (const id of ["ws_1", "ws_2"]) {
				store.createWorkspace({ id, name: id, description: "", metadata_json: "{}", now_ms: at })
			}
			const file = (id: string, workspace_id: string, size: number) => {
				const reserved = store.reserveFile({ id, workspace_id, now_ms: at })
				assert(reserved.status === "reserved")
				store.createFile({
					id,
					workspace_id,
					reservation: reserved.reservation,
					filename: `${id}.bin`,
					content_type: "application/octet-stream",
					size,
					sha256: "0".repeat(64),
					origin_session_id: "",
					origin_turn: 0,
					origin_path: "",
					expires_in_seconds: 0,
					internal: false,
					now_ms: at,
				})
			}
			file("file_1", "ws_1", 1_048_576)
			file("file_2", "ws_1", 10)
			store.deleteFile("file_2", at)
			store.confirmBytePurge("file", "file_2")
			file("file_3", "ws_2", 5)
			const reserved = store.reserveArtifactV2({ id: "art_1", workspace_id: "ws_1", now_ms: at })
			assert(reserved.status === "reserved")
			store.createArtifactV2({
				id: "art_1",
				workspace_id: "ws_1",
				reservation: reserved.reservation,
				name: "Report",
				manifest: "{}",
				capabilities: "{}",
				made_from: "{}",
				creation_request: "",
				file_count: 1,
				total_bytes: 300,
				now_ms: at,
			})
			store.createMemoryStoreV2({
				id: "memstore_1",
				workspace_id: "ws_1",
				name: "Notes",
				description: "",
				metadata_json: "{}",
				now_ms: at,
			})
			store.writeMemoryV2({
				id: "mem_1",
				workspace_id: "ws_1",
				memory_store_id: "memstore_1",
				path: "/a.md",
				content: "hello",
				content_sha256: "1".repeat(64),
				content_size_bytes: 5,
				precondition: { type: "none" },
				max_memories: 10,
				now_ms: at,
			})
			expect(await armTenantStorageCount(sql, alarms, at)).toBe(true)
			expect(await armTenantStorageCount(sql, alarms, at)).toBe(false)
			expect(alarms.list().map(({ kind, dueAt }) => [kind, dueAt])).toEqual([
				[TENANT_STORAGE_COUNT_JOB_KIND, midnight + day],
			])
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1" }).storage).toBeNull()

			at = midnight + day
			await runTenantAlarmJobs(store, alarms, at, { storageBatchLimit: 1 })
			expect(alarms.list()[0]?.dueAt).toBe(at + TENANT_RETENTION_CONTINUATION_DELAY_MS)
			at += TENANT_RETENTION_CONTINUATION_DELAY_MS
			await runTenantAlarmJobs(store, alarms, at, { storageBatchLimit: 1 })
			expect(alarms.list()[0]?.dueAt).toBe(midnight + 2 * day)
			const counted = {
				day_start_ms: midnight + day,
				files_bytes: 1_048_576,
				artifacts_bytes: 300,
				memories_bytes: 5,
			}
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1" }).storage).toEqual(counted)
			expect(store.listUsageLedgerRows({ workspace_id: "ws_2" }).storage).toMatchObject({
				files_bytes: 5,
			})
			expect(
				store.listUsageLedgerRows({ workspace_id: "ws_1", session_id: "sesn_1" }).storage,
			).toBeNull()

			file("file_4", "ws_1", 100)
			at = midnight + 2 * day
			await runTenantAlarmJobs(store, alarms, at)
			expect(
				store
					.aggregateUsageLedgerSeries({ workspace_id: "ws_1", from_ms: midnight }, "day")
					.buckets.map(({ bucket_start_ms, storage }) => [bucket_start_ms, storage?.files_bytes]),
			).toEqual([
				[midnight + day, 1_048_576],
				[midnight + 2 * day, 1_048_676],
			])
			expect(
				store.listUsageLedgerRows({ workspace_id: "ws_1", to_ms: midnight + 2 * day - 1 }).storage,
			).toEqual(counted)
			store.eraseWorkspaceRecords("ws_1")
			expect(store.listUsageLedgerRows({ workspace_id: "ws_1" }).storage).toBeNull()
		} finally {
			close()
		}
	})

	it("debits a machine-time budget once per tool call, an agent-time budget only by agent time, and blocks the agent's next request when one is reached", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 12, 0, 0)
		const scope = { workspace_id: "ws_machine", agent_id: "agnt_1", session_id: "sess_1" }
		const call = (id: string, duration_ms: number) => ({
			id,
			...scope,
			meter: "machine" as const,
			duration_ms,
			occurred_at_ms: at,
		})
		try {
			const store = makeTenantStore(sql, () => at)
			const machine = {
				workspace_id: scope.workspace_id,
				scope_kind: "agent" as const,
				scope_resource_id: scope.agent_id,
				metric: "machine_ms" as const,
				window_kind: "daily" as const,
				soft_limit: 500,
				hard_limit: 1000,
				action: "block" as const,
				period_key: "2026-12-11",
				now_ms: at,
			}
			expect(
				store.createWorkspaceBudget({ ...machine, id: "bdg_machine", name: "Machine" }).ok,
			).toBe(true)
			expect(
				store.createWorkspaceBudget({
					...machine,
					id: "bdg_tokens",
					name: "Tokens",
					metric: "total_tokens",
				}).ok,
			).toBe(true)
			expect(store.recordTimeUsage(call("evt_1", 600)).alerts).toEqual([
				{
					budget_id: "bdg_machine",
					event_type: "budget.threshold_reached",
					period_key: "2026-12-11",
					limit_units: 500,
					occurred_at: at,
				},
			])
			expect(store.workspaceBudgetAdmission(scope)).toBe("open")
			expect(
				store.createWorkspaceBudget({
					...machine,
					id: "bdg_agent",
					name: "Agent",
					metric: "agent_ms",
				}).ok,
			).toBe(true)
			const spent = (id: string) => store.getWorkspaceBudget(id)?.spent_units
			store.recordTimeUsage(call("evt_1", 600))
			expect(spent("bdg_machine")).toBe(600)
			expect(store.recordTimeUsage(call("evt_2", 400)).alerts).toEqual([
				{
					budget_id: "bdg_machine",
					event_type: "budget.exceeded",
					period_key: "2026-12-11",
					limit_units: 1000,
					occurred_at: at,
				},
			])
			store.recordTimeUsage({ ...call("evt_3", 250), meter: "agent" })
			expect([spent("bdg_machine"), spent("bdg_tokens"), spent("bdg_agent")]).toEqual([
				1000, 0, 250,
			])
			expect(store.workspaceBudgetAdmission(scope)).toBe("blocked")
		} finally {
			close()
		}
	})

	it("pages a store's memory index from the table, reading one page of rows and no more", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 15)
		let rowsRead = 0
		const counted: typeof sql = {
			transaction: sql.transaction,
			exec: (query, ...bindings) => {
				const rows = Array.from(sql.exec(query, ...bindings))
				if (query.includes("FROM memories_v2")) {
					rowsRead += rows.length
				}
				return rows
			},
		}
		try {
			const store = makeTenantStore(counted, () => at)
			store.createWorkspace({
				id: "ws_mem",
				name: "Mem",
				description: "",
				metadata_json: "{}",
				now_ms: at,
			})
			store.createMemoryStoreV2({
				id: "memstore_big",
				workspace_id: "ws_mem",
				name: "Big",
				description: "",
				metadata_json: "{}",
				now_ms: at,
			})
			const write = (path: string) =>
				store.writeMemoryV2({
					id: `mem_${path}`,
					workspace_id: "ws_mem",
					memory_store_id: "memstore_big",
					path,
					content: "x",
					content_sha256: "1".repeat(64),
					content_size_bytes: 1,
					precondition: { type: "none" },
					max_memories: 10_000,
					now_ms: at,
				})
			for (let n = 0; n < 1200; n += 1) {
				write(`/notes/n${String(n).padStart(4, "0")}.md`)
			}
			write("/notes2/other.md")
			write("/notes/sub/deep.md")
			const page = (extra: Partial<Parameters<typeof store.pageMemoryIndex>[0]> = {}) => {
				rowsRead = 0
				const answer = store.pageMemoryIndex({
					memory_store_id: "memstore_big",
					path_prefix: "/",
					direct_children_only: false,
					after_path: "",
					limit: 50,
					...extra,
				})
				return { answer, rowsRead }
			}
			const first = page()
			expect(first.answer.data).toHaveLength(50)
			expect(first.answer.has_more).toBe(true)
			expect(first.rowsRead).toBe(51)
			expect(first.answer.data[0]).toMatchObject({ path: "/notes/n0000.md", content_size_bytes: 1 })
			expect(first.answer.data[0]).not.toHaveProperty("content")

			const next = page({ after_path: first.answer.data.at(-1)?.path ?? "" })
			expect(next.answer.data[0]?.path).toBe("/notes/n0050.md")
			expect(next.rowsRead).toBe(51)

			const tail = "/notes/n1199.md"
			expect(
				page({ path_prefix: "/notes/", after_path: tail }).answer.data.map(({ path }) => path),
			).toEqual(["/notes/sub/deep.md"])
			expect(
				page({ path_prefix: "/notes", after_path: tail }).answer.data.map(({ path }) => path),
			).toEqual(["/notes/sub/deep.md", "/notes2/other.md"])
			expect(
				page({ path_prefix: "/notes/", direct_children_only: true, after_path: tail }).answer.data,
			).toEqual([])
			expect(
				page({ path_prefix: "/notes/", direct_children_only: true, limit: 1000 }).answer.data,
			).toHaveLength(1000)
			const top = page({ direct_children_only: true })
			expect(top.answer.data).toEqual([])
			expect(top.rowsRead).toBe(0)
		} finally {
			close()
		}
	})

	it("sets a storage budget to the stored bytes at each daily count and alerts once for each window and limit, carried by the workspace's next settlement", () => {
		const { sql, close } = makeTestDoSql()
		const day = 86_400_000
		const midnight = Date.UTC(2026, 11, 11)
		const at = midnight + 15 * 3_600_000
		const scope = { workspace_id: "ws_store", agent_id: "agnt_1", session_id: "sess_1" }
		const MiB = 1_048_576
		const call = (id: string, occurred_at_ms: number) => ({
			id,
			...scope,
			meter: "machine" as const,
			duration_ms: 10,
			occurred_at_ms,
		})
		try {
			const store = makeTenantStore(sql, () => at)
			store.createWorkspace({
				id: scope.workspace_id,
				name: "Store",
				description: "",
				metadata_json: "{}",
				now_ms: at,
			})
			const budget = {
				workspace_id: scope.workspace_id,
				scope_kind: "workspace" as const,
				scope_resource_id: "",
				metric: "storage_bytes" as const,
				window_kind: "daily" as const,
				soft_limit: MiB,
				hard_limit: 4 * MiB,
				action: "alert" as const,
				period_key: "2026-12-11",
				now_ms: at,
			}
			expect(store.createWorkspaceBudget({ ...budget, id: "bdg_storage", name: "Stored" }).ok).toBe(
				true,
			)
			const reserved = store.reserveFile({
				id: "file_1",
				workspace_id: scope.workspace_id,
				now_ms: at,
			})
			assert(reserved.status === "reserved")
			store.createFile({
				id: "file_1",
				workspace_id: scope.workspace_id,
				reservation: reserved.reservation,
				filename: "big.bin",
				content_type: "application/octet-stream",
				size: 2 * MiB,
				sha256: "0".repeat(64),
				origin_session_id: "",
				origin_turn: 0,
				origin_path: "",
				expires_in_seconds: 0,
				internal: false,
				now_ms: at,
			})
			const spent = () => store.getWorkspaceBudget("bdg_storage")?.spent_units
			expect(spent()).toBe(0)

			const counted = midnight + day
			store.countStorage(counted)
			expect(spent()).toBe(2 * MiB)
			expect(store.recordTimeUsage(call("evt_1", counted)).alerts).toEqual([
				{
					budget_id: "bdg_storage",
					event_type: "budget.threshold_reached",
					period_key: "2026-12-12",
					limit_units: MiB,
					occurred_at: counted,
				},
			])
			expect(store.recordTimeUsage(call("evt_1", counted)).alerts).toHaveLength(1)
			expect(store.recordTimeUsage(call("evt_2", counted)).alerts).toEqual([])

			store.countStorage(counted + day)
			expect(store.recordTimeUsage(call("evt_3", counted + day)).alerts).toEqual([
				expect.objectContaining({ period_key: "2026-12-13", limit_units: MiB }),
			])
			expect(store.getWorkspaceBudget("bdg_storage")?.period_key).toBe("2026-12-13")

			// Two counts can pass without any request to carry the earlier alert.
			store.countStorage(counted + 2 * day)
			store.countStorage(counted + 3 * day)
			const later = call("evt_4", counted + 3 * day)
			const pending = store.recordTimeUsage(later).alerts
			expect(pending).toHaveLength(2)
			expect(pending).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ period_key: "2026-12-14", occurred_at: counted + 2 * day }),
					expect.objectContaining({ period_key: "2026-12-15", occurred_at: counted + 3 * day }),
				]),
			)
			expect(store.recordTimeUsage(later).alerts).toEqual(pending)
			expect(store.recordTimeUsage(call("evt_5", counted + 3 * day)).alerts).toEqual([])
		} finally {
			close()
		}
	})

	it("carries a waiting storage alert whose budget was paused since, in its own workspace's next settlement", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 15)
		const day = 86_400_000
		try {
			const store = makeTenantStore(sql, () => at)
			const settle = (request_id: string, workspace_id: string) =>
				store.settleWorkspaceBudgets({
					workspace_id,
					agent_id: "agnt_1",
					session_id: "sess_1",
					request_id,
					total_tokens: 10,
					cost_micro_usd: 5,
					record_spend: true,
					check_runaway: true,
					max_count: 100,
					now_ms: at + day,
				}).alerts
			for (const id of ["ws_plain", "ws_paused"]) {
				store.createWorkspace({ id, name: id, description: "", metadata_json: "{}", now_ms: at })
			}
			expect(settle("req_1", "ws_plain")).toEqual([])

			const reserved = store.reserveFile({ id: "file_1", workspace_id: "ws_paused", now_ms: at })
			assert(reserved.status === "reserved")
			store.createFile({
				id: "file_1",
				workspace_id: "ws_paused",
				reservation: reserved.reservation,
				filename: "a.bin",
				content_type: "application/octet-stream",
				size: 700,
				sha256: "0".repeat(64),
				origin_session_id: "",
				origin_turn: 0,
				origin_path: "",
				expires_in_seconds: 0,
				internal: false,
				now_ms: at,
			})
			expect(
				store.createWorkspaceBudget({
					id: "bdg_paused",
					workspace_id: "ws_paused",
					name: "Stored",
					scope_kind: "workspace",
					scope_resource_id: "",
					metric: "storage_bytes",
					window_kind: "daily",
					soft_limit: 500,
					hard_limit: 4000,
					action: "alert",
					period_key: "2026-12-11",
					now_ms: at,
				}).ok,
			).toBe(true)
			store.countStorage(at + day)
			expect(store.pauseWorkspaceBudget("bdg_paused", "ws_paused", at + day)).toMatchObject({
				ok: true,
				budget: { status: "paused" },
			})

			// Another workspace's settlement leaves the alert waiting.
			expect(settle("req_2", "ws_plain")).toEqual([])
			const alert = [expect.objectContaining({ budget_id: "bdg_paused", limit_units: 500 })]
			expect(settle("req_3", "ws_paused")).toEqual(alert)
			expect(settle("req_3", "ws_paused")).toEqual(alert)
			expect(settle("req_4", "ws_paused")).toEqual([])
		} finally {
			close()
		}
	})

	it("starts a storage budget at the bytes the last count found", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 15)
		try {
			const store = makeTenantStore(sql, () => at)
			store.createWorkspace({
				id: "ws_late",
				name: "Late",
				description: "",
				metadata_json: "{}",
				now_ms: at,
			})
			const reserved = store.reserveFile({ id: "file_1", workspace_id: "ws_late", now_ms: at })
			assert(reserved.status === "reserved")
			store.createFile({
				id: "file_1",
				workspace_id: "ws_late",
				reservation: reserved.reservation,
				filename: "a.bin",
				content_type: "application/octet-stream",
				size: 700,
				sha256: "0".repeat(64),
				origin_session_id: "",
				origin_turn: 0,
				origin_path: "",
				expires_in_seconds: 0,
				internal: false,
				now_ms: at,
			})
			store.countStorage(at)
			const made = store.createWorkspaceBudget({
				id: "bdg_late",
				workspace_id: "ws_late",
				name: "Late",
				scope_kind: "workspace",
				scope_resource_id: "",
				metric: "storage_bytes",
				window_kind: "lifetime",
				soft_limit: 0,
				hard_limit: 1000,
				action: "alert",
				period_key: "lifetime",
				now_ms: at,
			})
			assert(made.ok)
			expect(made.budget.spent_units).toBe(700)
		} finally {
			close()
		}
	})

	it("debits, blocks and aborts on a workspace budget created after 120 other sessions' budgets", () => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 11, 12, 0, 0)
		const budget = (
			id: string,
			scope_kind: "session" | "workspace",
			scope_resource_id: string,
		) => ({
			id,
			workspace_id: "ws_many",
			name: id,
			scope_kind,
			scope_resource_id,
			metric: "total_spend_micro_usd" as const,
			window_kind: "lifetime" as const,
			soft_limit: 0,
			hard_limit: 100,
			action: "block" as const,
			period_key: "lifetime",
			now_ms: at,
		})
		const scope = { workspace_id: "ws_many", agent_id: "agnt_1", session_id: "sess_mine" }
		try {
			const store = makeTenantStore(sql, () => at)
			for (let i = 0; i < 120; i++) {
				expect(store.createWorkspaceBudget(budget(`bdg_s${i}`, "session", `sess_${i}`)).ok).toBe(
					true,
				)
			}
			expect(store.createWorkspaceBudget(budget("bdg_ws", "workspace", "")).ok).toBe(true)
			const settled = store.settleWorkspaceBudgets({
				...scope,
				request_id: "req_1",
				total_tokens: 10,
				cost_micro_usd: 200,
				record_spend: true,
				check_runaway: true,
				max_count: 100,
				now_ms: at,
			})
			expect(settled).toEqual({
				recorded_budget_ids: ["bdg_ws"],
				runaway: true,
				alerts: [
					{
						budget_id: "bdg_ws",
						event_type: "budget.exceeded",
						period_key: "lifetime",
						limit_units: 100,
						occurred_at: at,
					},
				],
			})
			expect(store.workspaceBudgetAdmission(scope)).toBe("blocked")
			expect(store.isRunawayOverWorkspaceBudget(scope)).toBe(true)
		} finally {
			close()
		}
	})

	it("raises each budget alert once per window and limit, and again when the request is retried", () => {
		const { sql, close } = makeTestDoSql()
		const day = Date.UTC(2026, 11, 11, 12, 0, 0)
		const nextDay = day + 24 * 60 * 60 * 1000
		const scope = { workspace_id: "ws_alerts", agent_id: "agnt_1", session_id: "sess_1" }
		try {
			const store = makeTenantStore(sql, () => day)
			expect(
				store.createWorkspaceBudget({
					id: "bdg_alert",
					workspace_id: "ws_alerts",
					name: "Daily alert",
					scope_kind: "workspace",
					scope_resource_id: "",
					metric: "total_spend_micro_usd",
					window_kind: "daily",
					soft_limit: 50,
					hard_limit: 100,
					action: "alert",
					period_key: "2026-12-11",
					now_ms: day,
				}).ok,
			).toBe(true)
			const settle = (request_id: string, cost_micro_usd: number, now_ms: number) =>
				store
					.settleWorkspaceBudgets({
						...scope,
						request_id,
						total_tokens: 1,
						cost_micro_usd,
						record_spend: true,
						check_runaway: false,
						max_count: 100,
						now_ms,
					})
					.alerts.map(({ event_type, period_key, limit_units }) => [
						event_type,
						period_key,
						limit_units,
					])
			expect(settle("req_1", 40, day)).toEqual([])
			expect(settle("req_2", 20, day + 1)).toEqual([["budget.threshold_reached", "2026-12-11", 50]])
			expect(settle("req_2", 20, day + 2)).toEqual([["budget.threshold_reached", "2026-12-11", 50]])
			expect(settle("req_3", 50, day + 3)).toEqual([["budget.exceeded", "2026-12-11", 100]])
			expect(settle("req_4", 50, day + 4)).toEqual([])
			expect(
				store.updateWorkspaceBudget({
					id: "bdg_alert",
					workspace_id: "ws_alerts",
					name: "Daily alert",
					soft_limit: 50,
					hard_limit: 200,
					action: "alert",
					now_ms: day + 5,
				}).ok,
			).toBe(true)
			expect(settle("req_5", 50, day + 6)).toEqual([["budget.exceeded", "2026-12-11", 200]])
			expect(settle("req_6", 220, nextDay)).toEqual([
				["budget.exceeded", "2026-12-12", 200],
				["budget.threshold_reached", "2026-12-12", 50],
			])
			expect(store.workspaceBudgetAdmission(scope)).toBe("open")
			expect(store.archiveWorkspaceBudget("bdg_alert", "ws_alerts", nextDay + 1).ok).toBe(true)
			expect(Array.from(sql.exec("SELECT 1 FROM budget_alerts"))).toEqual([])
		} finally {
			close()
		}
	})

	it("cleans webhook_outcome_dedup on deleteWebhookEndpoint and prunes rows past 14d retention", () => {
		const { sql, close } = makeTestDoSql()
		const dayMs = 24 * 60 * 60 * 1000
		const t0 = Date.UTC(2026, 11, 1, 0, 0, 0)
		const dedupIds = (webhookId?: string) =>
			Array.from(
				webhookId === undefined
					? sql.exec(
							"SELECT outcome_id FROM webhook_outcome_dedup ORDER BY recorded_at ASC, outcome_id ASC",
						)
					: sql.exec(
							"SELECT outcome_id FROM webhook_outcome_dedup WHERE webhook_id = ? ORDER BY outcome_id ASC",
							webhookId,
						),
				(row) => String(row["outcome_id"]),
			)
		try {
			expect(WEBHOOK_OUTCOME_DEDUP_RETENTION_MS).toBe(14 * dayMs)
			const store = makeTenantStore(sql, () => t0)
			for (const id of ["wh_1", "wh_2"]) {
				expect(
					store.createWebhookEndpoint({
						id,
						workspace_id: "ws_acme",
						url: `https://example.com/${id}`,
						description: id,
						event_types: "agent.created",
						secret_salt: "salt",
						now_ms: t0,
					}).ok,
				).toBe(true)
			}
			const record = (
				id: string,
				outcomeId: string,
				outcome: "failed" | "delivered",
				observedAt: number,
				nowMs = observedAt,
			) =>
				store.recordWebhookOutcome({
					id,
					outcome_id: outcomeId,
					definition_revision: 1,
					outcome,
					observed_at: observedAt,
					now_ms: nowMs,
				})

			record("wh_1", "out_1a", "failed", t0)
			record("wh_1", "out_1b", "failed", t0 + 100)
			record("wh_2", "out_expired_1", "failed", t0)
			record("wh_2", "out_expired_2", "delivered", t0 + 1000)

			// Deleting wh_1 clears its dedup rows; late outcomes do not re-orphan rows; wh_2 stays intact.
			expect(store.deleteWebhookEndpoint("wh_1", "ws_acme", t0 + 1500).ok).toBe(true)
			expect(dedupIds("wh_1")).toEqual([])
			record("wh_1", "out_1c_late", "failed", t0 + 2000)
			expect(dedupIds("wh_1")).toEqual([])
			expect(dedupIds("wh_2")).toEqual(["out_expired_1", "out_expired_2"])

			// Exact 14-day boundary retains out_expired_1; past 14d prunes expired rows while keeping in-window rows idempotent.
			record("wh_2", "out_in_window", "failed", t0 + 10 * dayMs)
			record(
				"wh_2",
				"out_boundary",
				"delivered",
				t0 + 10 * dayMs + 1000,
				t0 + WEBHOOK_OUTCOME_DEDUP_RETENTION_MS,
			)
			expect(dedupIds()).toEqual([
				"out_expired_1",
				"out_expired_2",
				"out_in_window",
				"out_boundary",
			])

			const freshAt = t0 + WEBHOOK_OUTCOME_DEDUP_RETENTION_MS + 2000
			expect(record("wh_2", "out_fresh", "failed", freshAt)?.consecutive_failures).toBe(1)
			expect(dedupIds()).toEqual(["out_in_window", "out_boundary", "out_fresh"])
			expect(record("wh_2", "out_fresh", "failed", freshAt + 1000)?.consecutive_failures).toBe(1)
		} finally {
			close()
		}
	})

	it("keeps one valid chain when callers of this and an earlier release append with a head that has moved", async () => {
		const tenantMem = makeTenantClientMemory(() => 0)
		const wsId = WorkspaceId.make("ws_audit_moved")
		const store = tenantMem.storeFor(wsId)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const digest = yield* Digest.Digest
					// Both callers read the empty chain, then append.
					const [first, second] = yield* Effect.forEach(["aud_1", "aud_2"], (id) =>
						Effect.gen(function* () {
							const content = {
								workspace_id: wsId,
								action: "agent.created",
								actor_id: "key_test",
								resource_id: id,
								detail_json: "{}",
								occurred_at_ms: 1,
							}
							const content_hash = yield* computeAuditContentHash(digest, {
								...content,
								sequence: 1,
							})
							return {
								...content,
								id,
								previous_head_hash: "",
								content_hash,
								head_hash: yield* computeAuditHeadHash(digest, "", content_hash),
								redaction_target_record_id: "",
								redaction_original_hash: "",
								redaction_replacement_hash: "",
							}
						}),
					)
					if (first === undefined || second === undefined) {
						throw new Error("Entries missing")
					}
					expect(store.getAuditChainHead(wsId).head_hash).toBe("")
					// A caller of an earlier release still names the head it read, then inserts its entry again.
					const earlierCaller = (entry: typeof first) => {
						const appended = store.appendAuditChainRecord({ ...entry, expected_sequence: 0 })
						store.insertAuditChainRow({ ...entry, sequence: 1 })
						return appended
					}
					const caller = (change: string) =>
						auditSavedChange({
							workspace_id: wsId,
							action: "api_key.created",
							resource_id: change,
							change,
						})
					expect(earlierCaller(first)).toMatchObject({ ok: true, sequence: 1 })
					yield* caller("key_1")
					expect(earlierCaller(second)).toMatchObject({ ok: true, sequence: 3 })
					yield* caller("key_2")
					expect(earlierCaller(second)).toMatchObject({ ok: true, sequence: 3, repeated: true })
					yield* caller("key_1")
					expect(
						store
							.listAuditChainRowsChronological(wsId)
							.records.map(({ resource_id, sequence }) => [sequence, resource_id]),
					).toEqual([
						[1, "aud_1"],
						[2, "key_1"],
						[3, "aud_2"],
						[4, "key_2"],
					])
					const verify = yield* makeWorkspaceAuditVerifier
					expect(yield* verify(wsId)).toMatchObject({ valid: true, checked_records: 4 })
				}).pipe(
					Effect.provide([
						tenantMem.layer,
						TenantAuditStore.pipe(Layer.provide(tenantMem.layer)),
						Digest.layerWebCrypto,
						SecureRandom.layerWebCrypto,
					]),
				),
			)
		} finally {
			tenantMem.close()
		}
	})

	it("prunes audit_records older than 30d with checkpointed hash-chain continuity and still detects tampering", async () => {
		const dayMs = 24 * 60 * 60 * 1000
		const t0 = Date.UTC(2026, 10, 1, 0, 0, 0)
		const wsId = WorkspaceId.make("ws_retention_audit")
		const tenantMem = makeTenantClientMemory(() => t0)

		const appendHashedRecord = (
			workspaceId: WorkspaceId,
			id: string,
			action: string,
			occurredAtMs: number,
		) =>
			Effect.gen(function* () {
				const digest = yield* Digest.Digest
				const store = tenantMem.storeFor(workspaceId)
				const head = store.getAuditChainHead(workspaceId)
				const sequence = head.sequence + 1
				const detailJson = JSON.stringify({ seq: sequence })
				const contentHash = yield* computeAuditContentHash(digest, {
					workspace_id: workspaceId,
					sequence,
					action,
					actor_id: "key_test",
					resource_id: `res_${sequence}`,
					detail_json: detailJson,
					occurred_at_ms: occurredAtMs,
				})
				const headHash = yield* computeAuditHeadHash(digest, head.head_hash, contentHash)
				const result = store.appendAuditChainRecord({
					id,
					workspace_id: workspaceId,
					expected_sequence: head.sequence,
					action,
					actor_id: "key_test",
					resource_id: `res_${sequence}`,
					detail_json: detailJson,
					previous_head_hash: head.head_hash,
					content_hash: contentHash,
					head_hash: headHash,
					redaction_target_record_id: "",
					redaction_original_hash: "",
					redaction_replacement_hash: "",
					occurred_at_ms: occurredAtMs,
				})
				expect(result.ok).toBe(true)
			})

		try {
			expect(AUDIT_RECORD_RETENTION_MS).toBe(30 * dayMs)
			const auditLayer = TenantAuditStore.pipe(Layer.provide(tenantMem.layer))
			const env = Layer.mergeAll(tenantMem.layer, auditLayer, Digest.layerWebCrypto)

			await Effect.runPromise(
				Effect.gen(function* () {
					// Seed 3 records at t0 (expired at t0 + 31d + 1) and 3 records at t0 + 31d (retained).
					for (let i = 1; i <= 3; i += 1) {
						yield* appendHashedRecord(wsId, `aud_old_${i}`, "agent.created", t0 + i * 1000)
					}
					for (let i = 4; i <= 6; i += 1) {
						yield* appendHashedRecord(
							wsId,
							`aud_new_${i}`,
							"agent.updated",
							t0 + 31 * dayMs + i * 1000,
						)
					}

					const verify = yield* makeWorkspaceAuditVerifier
					const beforePrune = yield* verify(wsId)
					expect(beforePrune).toMatchObject({
						valid: true,
						checked_records: 6,
						head_sequence: 6,
						first_invalid_sequence: null,
					})

					const store = tenantMem.storeFor(wsId)
					const pruned = store.pruneExpiredRetentionData(t0 + 31 * dayMs + 10_000)
					expect(pruned.audit_records_pruned).toBe(3)
					expect(pruned.has_more).toBe(false)
					expect(pruned.has_retained_data).toBe(true)

					const headAfter = store.getAuditChainHead(wsId)
					expect(headAfter.sequence).toBe(6)
					expect(headAfter.pruned_through_sequence).toBe(3)
					expect(headAfter.pruned_head_hash.length).toBeGreaterThan(0)

					const remaining = store.listAuditChainRowsChronological(wsId)
					expect(remaining.records.map((r) => r.sequence)).toEqual([4, 5, 6])
					expect(remaining.records[0]?.previous_head_hash).toBe(headAfter.pruned_head_hash)

					// Hash-chain verification seamlessly succeeds across the pruned checkpoint anchor.
					const afterPrune = yield* verify(wsId)
					expect(afterPrune).toMatchObject({
						valid: true,
						checked_records: 3,
						head_sequence: 6,
						head_hash: headAfter.head_hash,
						first_invalid_sequence: null,
						reason: null,
					})

					// Tampering with a retained row MUST still fail verification.
					const db = tenantMem.dbFor(wsId)
					db.prepare("UPDATE audit_records SET action = 'tampered.action' WHERE sequence = 5").run()
					const tampered = yield* verify(wsId)
					expect(tampered).toMatchObject({
						valid: false,
						first_invalid_sequence: 5,
					})

					// Restoring row 5 and pruning ALL remaining rows (at t0 + 62d) still verifies cleanly.
					db.prepare("UPDATE audit_records SET action = 'agent.updated' WHERE sequence = 5").run()
					const prunedAll = store.pruneExpiredRetentionData(t0 + 62 * dayMs)
					expect(prunedAll.audit_records_pruned).toBe(3)
					expect(store.listAuditChainRowsChronological(wsId).records).toEqual([])
					const headEmpty = store.getAuditChainHead(wsId)
					expect(headEmpty.pruned_through_sequence).toBe(6)
					expect(headEmpty.pruned_head_hash).toBe(headEmpty.head_hash)
					const verifyEmpty = yield* verify(wsId)
					expect(verifyEmpty).toMatchObject({
						valid: true,
						checked_records: 0,
						head_sequence: 6,
						first_invalid_sequence: null,
					})
				}).pipe(Effect.provide(env)),
			)
		} finally {
			tenantMem.close()
		}
	})

	it("paginates chronological audit verify/export and aggregates >500 usage rows in SQLite", async () => {
		const hourMs = 3_600_000
		const dayMs = 24 * hourMs
		const t0 = Date.UTC(2026, 11, 1, 0, 0, 0)
		const wsId = WorkspaceId.make("ws_bounded_reads")
		const tenantMem = makeTenantClientMemory(() => t0)

		const auditPageCalls: Array<{
			readonly after_sequence: number | undefined
			readonly limit: number | undefined
			readonly returned: number
		}> = []
		let seriesCalls = 0

		const baseService = tenantMem.service
		const spiedTenantClient: TenantClientService = {
			...baseService,
			forTenant: (tenantId) => {
				const inner = baseService.forTenant(tenantId)
				return {
					...inner,
					listAuditChainRowsChronological: (workspaceId, options) =>
						inner.listAuditChainRowsChronological(workspaceId, options).pipe(
							Effect.tap((page) =>
								Effect.sync(() => {
									auditPageCalls.push({
										after_sequence: options?.after_sequence,
										limit: options?.limit,
										returned: page.records.length,
									})
								}),
							),
						),
					aggregateUsageLedgerSeries: (filter, granularity) =>
						inner.aggregateUsageLedgerSeries(filter, granularity).pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									seriesCalls += 1
								}),
							),
						),
				}
			},
		}

		const tenantLayer = Layer.succeed(TenantClient, spiedTenantClient)
		const auditLayer = TenantAuditStore.pipe(Layer.provide(tenantLayer))
		const usageLayer = TenantUsageStore.pipe(Layer.provide(tenantLayer))
		const env = Layer.mergeAll(tenantLayer, auditLayer, usageLayer, Digest.layerWebCrypto)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const digest = yield* Digest.Digest
					const store = tenantMem.storeFor(wsId)
					const totalAudit = 620
					let prevHead = ""
					for (let seq = 1; seq <= totalAudit; seq += 1) {
						const occurredAtMs = t0 + seq * 1000
						const action = seq % 2 === 0 ? "agent.updated" : "agent.created"
						const detailJson = JSON.stringify({ idx: seq })
						const contentHash = yield* computeAuditContentHash(digest, {
							workspace_id: wsId,
							sequence: seq,
							action,
							actor_id: "key_1",
							resource_id: `agnt_${seq}`,
							detail_json: detailJson,
							occurred_at_ms: occurredAtMs,
						})
						const headHash = yield* computeAuditHeadHash(digest, prevHead, contentHash)
						const appended = store.appendAuditChainRecord({
							id: `aud_${seq}`,
							workspace_id: wsId,
							expected_sequence: seq - 1,
							action,
							actor_id: "key_1",
							resource_id: `agnt_${seq}`,
							detail_json: detailJson,
							previous_head_hash: prevHead,
							content_hash: contentHash,
							head_hash: headHash,
							redaction_target_record_id: "",
							redaction_original_hash: "",
							redaction_replacement_hash: "",
							occurred_at_ms: occurredAtMs,
						})
						expect(appended.ok).toBe(true)
						prevHead = headHash
					}

					// 1. Audit verify walks bounded pages (never full-table unbounded fetch).
					const verify = yield* makeWorkspaceAuditVerifier
					const verified = yield* verify(wsId)
					expect(verified).toMatchObject({
						valid: true,
						checked_records: totalAudit,
						head_sequence: totalAudit,
						first_invalid_sequence: null,
					})
					expect(auditPageCalls.length).toBeGreaterThanOrEqual(
						Math.ceil(totalAudit / AUDIT_CHRONOLOGICAL_PAGE_SIZE),
					)
					expect(auditPageCalls.every((c) => c.returned <= AUDIT_CHRONOLOGICAL_PAGE_SIZE)).toBe(
						true,
					)

					// 2. Chronological export paging via AuditStore walks all 620 rows in bounded pages.
					auditPageCalls.length = 0
					const auditStore = yield* AuditStore
					const exportedSeqs: Array<number> = []
					let afterSequence: number | undefined = undefined
					while (true) {
						const page: AuditChronologicalPage = yield* auditStore.listChronologicalPage(wsId, {
							...(afterSequence === undefined ? {} : { after_sequence: afterSequence }),
							limit: AUDIT_CHRONOLOGICAL_PAGE_SIZE,
						})
						for (const row of page.records) {
							exportedSeqs.push(row.sequence)
						}
						if (page.next_after_sequence === null) {
							break
						}
						afterSequence = page.next_after_sequence
					}
					expect(exportedSeqs).toHaveLength(totalAudit)
					expect(exportedSeqs[0]).toBe(1)
					expect(exportedSeqs.at(-1)).toBe(totalAudit)
					expect(auditPageCalls.length).toBeGreaterThanOrEqual(3)
					expect(Schema.is(AuditExportResponse)).toBeTypeOf("function")

					// 3. Insert 650 usage rows across 3 days and verify SQLite GROUP BY series matches JS sums exactly.
					const totalUsage = 650
					const expectedDayBuckets = new Map<
						number,
						{
							requests: number
							input_tokens: number
							output_tokens: number
							total_tokens: number
							cost_micro_usd: number
						}
					>()
					const expectedHourBuckets = new Map<
						number,
						{
							requests: number
							input_tokens: number
							output_tokens: number
							total_tokens: number
							cost_micro_usd: number
						}
					>()
					let expectedTotals = {
						requests: 0,
						input_tokens: 0,
						output_tokens: 0,
						total_tokens: 0,
						cost_micro_usd: 0,
					}
					for (let i = 0; i < totalUsage; i += 1) {
						const dayOffset = i % 3
						const hourOffset = i % 6
						const occurredAtMs = t0 + dayOffset * dayMs + hourOffset * hourMs + (i % 500) * 1000
						const inputTokens = 10 + (i % 17)
						const outputTokens = 5 + (i % 11)
						const totalTokens = inputTokens + outputTokens
						const cost = 100 + (i % 23) * 10
						const agentId = i % 2 === 0 ? "agnt_a" : "agnt_b"
						store.recordUsageSettlement({
							id: `ureq_${i}`,
							workspace_id: wsId,
							session_id: `sess_${i % 5}`,
							agent_id: agentId,
							model: "anthropic/claude-sonnet-4-5",
							input_tokens: inputTokens,
							output_tokens: outputTokens,
							total_tokens: totalTokens,
							cost_micro_usd: cost,
							occurred_at_ms: occurredAtMs,
						})
						expectedTotals = {
							requests: expectedTotals.requests + 1,
							input_tokens: expectedTotals.input_tokens + inputTokens,
							output_tokens: expectedTotals.output_tokens + outputTokens,
							total_tokens: expectedTotals.total_tokens + totalTokens,
							cost_micro_usd: expectedTotals.cost_micro_usd + cost,
						}
						const dayStart = Math.floor(occurredAtMs / dayMs) * dayMs
						const prevDay = expectedDayBuckets.get(dayStart) ?? {
							requests: 0,
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							cost_micro_usd: 0,
						}
						expectedDayBuckets.set(dayStart, {
							requests: prevDay.requests + 1,
							input_tokens: prevDay.input_tokens + inputTokens,
							output_tokens: prevDay.output_tokens + outputTokens,
							total_tokens: prevDay.total_tokens + totalTokens,
							cost_micro_usd: prevDay.cost_micro_usd + cost,
						})
						const hourStart = Math.floor(occurredAtMs / hourMs) * hourMs
						const prevHour = expectedHourBuckets.get(hourStart) ?? {
							requests: 0,
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							cost_micro_usd: 0,
						}
						expectedHourBuckets.set(hourStart, {
							requests: prevHour.requests + 1,
							input_tokens: prevHour.input_tokens + inputTokens,
							output_tokens: prevHour.output_tokens + outputTokens,
							total_tokens: prevHour.total_tokens + totalTokens,
							cost_micro_usd: prevHour.cost_micro_usd + cost,
						})
					}

					const usageStore = yield* UsageStore
					const daySeries = yield* usageStore.series({ workspace_id: wsId }, "day")
					expect(seriesCalls).toBe(1)
					expect(daySeries.totals).toEqual({ ...expectedTotals, unpriced_requests: 0 })
					expect(daySeries.buckets).toEqual(
						[...expectedDayBuckets.entries()]
							.toSorted(([a], [b]) => a - b)
							.map(([bucket_start_ms, b]) => ({
								bucket_start_ms,
								...b,
								unpriced_requests: 0,
								machine_ms: 0,
								agent_ms: 0,
								storage: null,
							})),
					)
					expect(daySeries.buckets).toHaveLength(3)

					const hourSeries = yield* usageStore.series({ workspace_id: wsId }, "hour")
					expect(hourSeries.totals).toEqual({ ...expectedTotals, unpriced_requests: 0 })
					expect(hourSeries.buckets).toEqual(
						[...expectedHourBuckets.entries()]
							.toSorted(([a], [b]) => a - b)
							.map(([bucket_start_ms, b]) => ({
								bucket_start_ms,
								...b,
								unpriced_requests: 0,
								machine_ms: 0,
								agent_ms: 0,
								storage: null,
							})),
					)

					// Filtered series by agent_id and time range
					const filtered = yield* usageStore.series(
						{
							workspace_id: wsId,
							agent_id: "agnt_a" as never,
							from_ms: t0 + dayMs,
							to_ms: t0 + 2 * dayMs - 1,
						},
						"day",
					)
					expect(filtered.buckets).toHaveLength(1)
					expect(filtered.buckets[0]?.bucket_start_ms).toBe(t0 + dayMs)
					expect(filtered.totals.requests).toBe(filtered.buckets[0]?.requests)
				}).pipe(Effect.provide(env)),
			)
		} finally {
			tenantMem.close()
		}
	})

	it("keeps a run's answer for its key for a day, then deletes it, and deletes it with the workspace", async () => {
		const { sql, close } = makeTestDoSql()
		const t0 = Date.UTC(2026, 11, 1, 9, 0, 0)
		const hourMs = 60 * 60 * 1000
		const kept = () =>
			Array.from(
				sql.exec("SELECT key_hash, result_json FROM idempotency_keys ORDER BY key_hash"),
			).map((row) => [row["key_hash"], row["result_json"]])
		try {
			const store = makeTenantStore(sql, () => t0)
			const alarms = makeAlarmJobs(sql, { setAlarm: () => {}, deleteAlarm: () => {} })
			const claim = (key_hash: string, attempt_id: string, fingerprint: string, at: number) =>
				store.claimRun({ key_hash, attempt_id, fingerprint }, at)
			const answer = '{"text":"private reply"}'

			// Another key of the workspace armed the clean-up six hours before the run.
			await armTenantRetentionAlarm(sql, alarms, t0 - 6 * hourMs)
			expect(claim("k1", "first", "body", t0)).toEqual({ attempt_id: "first", answer: null })
			expect(claim("k1", "second", "body", t0 + 1)).toEqual({ attempt_id: "first", answer: null })
			expect(claim("k1", "second", "other body", t0 + 1)).toEqual({ error: "idempotency_reused" })
			const first = { key_hash: "k1", attempt_id: "first" }
			const held = { attempt_id: "first", answer: { json: answer } }
			expect(store.keepRunAnswer({ ...first, answer_json: answer })).toEqual(held)
			expect(store.keepRunAnswer({ ...first, answer_json: '{"text":"later"}' })).toEqual(held)
			store.releaseRun(first)
			expect(claim("k1", "second", "body", t0 + 2)).toEqual(held)

			for (const at of [18, 24]) {
				await runTenantAlarmJobs(store, alarms, t0 + at * hourMs)
				expect(kept()).toEqual([["k1", answer]])
			}
			await runTenantAlarmJobs(store, alarms, t0 + 25 * hourMs)
			expect(kept()).toEqual([])

			// A key is free after its day even when the clean-up is late.
			claim("k2", "old", "body", t0)
			expect(claim("k2", "new", "other body", t0 + 25 * hourMs)).toEqual({
				attempt_id: "new",
				answer: null,
			})
			expect(
				store.keepRunAnswer({ key_hash: "k2", attempt_id: "old", answer_json: answer }),
			).toBeNull()
			expect(
				store.keepRunAnswer({
					key_hash: "k2",
					attempt_id: "new",
					answer_json: JSON.stringify("€".repeat(MAX_KEPT_RUN_ANSWER_BYTES / 2)),
				}),
			).toEqual({ attempt_id: "new", answer: "too_large" })
			expect(kept()).toEqual([["k2", '"too_large"']])

			store.eraseWorkspaceRecords("ws_1")
			expect(kept()).toEqual([])
		} finally {
			close()
		}
	})

	it("removes the rows of an earlier release for resources that no list reads from the index", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeTenantStore(sql, () => 1000)
			const row = (kind: string, id: string, status: number) => ({
				kind,
				id,
				workspace_id: "ws_acme",
				created_at: 1000,
				agent_id: null,
				status,
				resource_created_at: 1000,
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
				session_status: null,
				session_status_seq: null,
				session_requires_action: null,
			})
			store.recordListingRows(
				[
					row("agent", "a", 0),
					row("artifact", "b", 1),
					row("environment", "c", 2),
					row("file", "d", 0),
					row("memory_store", "e", 0),
					row("session", "f", 0),
					row("automation", "g", 0),
					row("deployment_run", "h", 0),
				],
				[],
			)
			const kept = () => [...sql.exec("SELECT id FROM listing ORDER BY id")].map(({ id }) => id)
			expect(store.pruneExpiredRetentionData(1000, 4).has_more).toBe(true)
			expect(kept()).toHaveLength(4)
			expect(store.pruneExpiredRetentionData(1000, 4).has_more).toBe(false)
			expect(kept()).toEqual(["f", "g", "h"])
		} finally {
			close()
		}
	})

	it("prunes expired idempotency_keys, budget_spend_dedup, listing tombstones, session_listing_memory, and webhook_subscription_history in bounded batches via alarm_jobs", async () => {
		const { sql, close } = makeTestDoSql()
		const dayMs = 24 * 60 * 60 * 1000
		const t0 = Date.UTC(2026, 9, 1, 0, 0, 0)
		let clock = t0
		const countTable = (table: string, where = "") => {
			const row = Array.from(
				sql.exec(`SELECT COUNT(*) AS n FROM ${table}${where === "" ? "" : ` WHERE ${where}`}`),
			)[0]
			return Number(row?.["n"] ?? 0)
		}
		try {
			expect(IDEMPOTENCY_KEY_RETENTION_MS).toBe(dayMs)
			expect(BUDGET_SPEND_DEDUP_RETENTION_MS).toBe(35 * dayMs)
			expect(LISTING_TOMBSTONE_RETENTION_MS).toBe(30 * dayMs)
			expect(WEBHOOK_SUBSCRIPTION_HISTORY_RETENTION_MS).toBe(30 * dayMs)
			expect(TENANT_RETENTION_PRUNE_BATCH).toBe(500)

			const store = makeTenantStore(sql, () => clock)
			const scheduledAlarms: Array<number | null> = []
			const alarms = makeAlarmJobs(sql, {
				setAlarm: (at) => {
					scheduledAlarms.push(at)
				},
				deleteAlarm: () => {
					scheduledAlarms.push(null)
				},
			})

			// 1. Seed 5 old + 2 fresh idempotency_keys (using small batch limit=3 later to test bounded drain).
			for (let i = 0; i < 5; i += 1) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('agent:create', ?, 'fp', ?, '{}', ?)",
					`old_key_${i}`,
					`agnt_old_${i}`,
					t0 + i * 1000,
				)
			}
			for (let i = 0; i < 2; i += 1) {
				sql.exec(
					"INSERT INTO idempotency_keys (scope, key_hash, fingerprint, resource_id, result_json, created_at) VALUES ('agent:create', ?, 'fp', ?, '{}', ?)",
					`fresh_key_${i}`,
					`agnt_fresh_${i}`,
					t0 + 40 * dayMs - 60_000 + i * 1000,
				)
			}

			// 2. Seed aged (>35d) and fresh (<35d) budget_spend_dedup rows.
			for (let i = 0; i < 4; i += 1) {
				sql.exec(
					"INSERT INTO budget_spend_dedup (budget_id, request_id, recorded_at) VALUES ('bdg_1', ?, ?)",
					`old_req_${i}`,
					t0 + i * 1000,
				)
			}
			sql.exec(
				"INSERT INTO budget_spend_dedup (budget_id, request_id, recorded_at) VALUES ('bdg_1', 'fresh_req', ?)",
				t0 + 10 * dayMs,
			)

			// 3. Seed deleted listing tombstones (old + recent) and session_listing_memory (live, deleted, orphaned).
			const listingRow = (id: string, status: number, createdAt: number) => ({
				kind: "session",
				id,
				workspace_id: "ws_1",
				created_at: createdAt,
				agent_id: "agnt_1",
				status,
				resource_created_at: createdAt,
				resource_name_search: null,
				resource_name_version: null,
				session_agent_version: 1,
				session_title_search: null,
				file_name_search: null,
				file_session_id: null,
				deployment_id: null,
				run_trigger: null,
				run_has_error: null,
				run_status: null,
				session_status: "idle",
				session_status_seq: 1,
				session_requires_action: 0,
			})
			clock = t0
			store.recordListingRows(
				[
					listingRow("sess_live", 0, t0),
					listingRow("sess_old_del", 0, t0),
					listingRow("sess_recent_del", 0, t0),
				],
				[
					{ session_id: "sess_live", memory_store_id: "ms_1" },
					{ session_id: "sess_old_del", memory_store_id: "ms_1" },
					{ session_id: "sess_orphan", memory_store_id: "ms_1" },
				],
			)
			// Mark sess_old_del deleted at t0 + 1000 (will be >30d old at t0 + 40d).
			clock = t0 + 1000
			store.recordListingRows([listingRow("sess_old_del", 2, t0)], [])
			// Mark sess_recent_del deleted at t0 + 35d (only 5d old at t0 + 40d -> MUST be kept!).
			clock = t0 + 35 * dayMs
			store.recordListingRows([listingRow("sess_recent_del", 2, t0)], [])

			// 4. Seed webhook_subscription_history:
			//    - wh_live: created at t0, updated at t0 + 1d, updated at t0 + 2d (only latest baseline row kept at t0 + 40d!)
			//    - wh_deleted: created at t0, deleted at t0 + 1d (all history pruned at t0 + 40d!)
			store.createWebhookEndpoint({
				id: "wh_live",
				workspace_id: "ws_1",
				url: "https://example.com/live",
				description: "live",
				event_types: "agent.created",
				secret_salt: "s1",
				now_ms: t0,
			})
			store.updateWebhookEndpoint({
				id: "wh_live",
				workspace_id: "ws_1",
				url: null,
				description: null,
				event_types: "agent.updated",
				reactivate: false,
				now_ms: t0 + dayMs,
			})
			store.updateWebhookEndpoint({
				id: "wh_live",
				workspace_id: "ws_1",
				url: null,
				description: null,
				event_types: "agent.archived",
				reactivate: false,
				now_ms: t0 + 2 * dayMs,
			})
			store.createWebhookEndpoint({
				id: "wh_deleted",
				workspace_id: "ws_1",
				url: "https://example.com/del",
				description: "del",
				event_types: "agent.created",
				secret_salt: "s2",
				now_ms: t0,
			})
			store.deleteWebhookEndpoint("wh_deleted", "ws_1", t0 + dayMs)

			// 5. Arm retention alarm and drain in bounded batches (limit=3) via runTenantAlarmJobs.
			const runAt = t0 + 40 * dayMs
			await armTenantRetentionAlarm(sql, alarms, runAt - TENANT_RETENTION_INTERVAL_MS)
			expect(alarms.list()).toHaveLength(1)

			// Pass 1 (batchLimit=3): hits limit -> schedules short continuation (+5s).
			await runTenantAlarmJobs(store, alarms, runAt, { retentionBatchLimit: 3 })
			expect(countTable("idempotency_keys")).toBe(4) // 5 old - 3 = 2 old + 2 fresh
			expect(countTable("budget_spend_dedup")).toBe(2) // 4 old - 3 = 1 old + 1 fresh
			const afterPass1 = alarms.list()
			expect(afterPass1).toHaveLength(1)
			expect(afterPass1[0]?.dueAt).toBe(runAt + TENANT_RETENTION_CONTINUATION_DELAY_MS)

			// Pass 2 (batchLimit=3): finishes remaining backlog -> schedules next daily tick (+24h).
			const pass2At = runAt + TENANT_RETENTION_CONTINUATION_DELAY_MS
			await runTenantAlarmJobs(store, alarms, pass2At, { retentionBatchLimit: 3 })
			expect(countTable("idempotency_keys")).toBe(2)
			expect(countTable("budget_spend_dedup")).toBe(1)
			// sess_old_del pruned; sess_live & sess_recent_del retained.
			expect(countTable("listing", "id = 'sess_old_del'")).toBe(0)
			expect(countTable("listing", "id = 'sess_recent_del'")).toBe(1)
			expect(countTable("listing", "id = 'sess_live'")).toBe(1)
			// Only sess_live mount survives in session_listing_memory.
			expect(countTable("session_listing_memory")).toBe(1)
			expect(countTable("session_listing_memory", "session_id = 'sess_live'")).toBe(1)
			// wh_deleted history completely pruned; wh_live keeps its single baseline row so active delivery still works!
			expect(store.listWebhookSubscriptionHistory("wh_deleted")).toEqual([])
			const liveHistory = store.listWebhookSubscriptionHistory("wh_live")
			expect(liveHistory).toHaveLength(1)
			expect(liveHistory[0]?.event_types).toBe("agent.archived")
			expect(store.getWebhookSubscriptionAt("wh_live", pass2At + dayMs)).toMatchObject({
				active: true,
				event_types: "agent.archived",
			})
			const afterPass2 = alarms.list()
			expect(afterPass2).toHaveLength(1)
			// The next pass comes when the older of the two keys left has had its 24 hours.
			expect(afterPass2[0]?.dueAt).toBe(runAt - 60_000 + IDEMPOTENCY_KEY_RETENTION_MS + 1)
		} finally {
			close()
		}
	})
})

it("attributes replayed machine and agent receipts to their submitting automation", () => {
	const { sql, close } = makeTestDoSql()
	const at = Date.UTC(2026, 11, 11, 12)
	try {
		const store = makeTenantStore(sql, () => at)
		const scope = { workspace_id: "ws_1", agent_id: "agnt_1", session_id: "sesn_1" }
		const a = { ...scope, automation_id: "auto_a" }
		const b = { ...scope, automation_id: "auto_b" }
		for (const [owner, id, machine, agent] of [
			[b, "b", 50, 300],
			[a, "a", 1004, 3000],
			[scope, "manual", 6, 100],
		] as const) {
			for (const meter of ["agent", "machine"] as const) {
				const receipt = {
					...owner,
					id: id + meter,
					meter,
					duration_ms: meter === "machine" ? machine : agent,
					occurred_at_ms: at,
				}
				store.recordTimeUsage(receipt)
				store.recordTimeUsage(receipt)
			}
		}
		for (const [filter, machine_ms, agent_ms] of [
			[a, 1004, 3000],
			[b, 50, 300],
			[scope, 1060, 3400],
			[{ workspace_id: "ws_1" }, 1060, 3400],
		] as const) {
			expect(store.listUsageLedgerRows(filter)).toMatchObject({ machine_ms, agent_ms })
			expect(store.aggregateUsageLedgerSeries(filter, "hour").buckets).toMatchObject([
				{ bucket_start_ms: at, machine_ms, agent_ms },
			])
		}
	} finally {
		close()
	}
})

it.each([100, 101, 201])(
	"settles a matching budget at position %i across tied pages",
	(position) => {
		const { sql, close } = makeTestDoSql()
		const at = Date.UTC(2026, 11, 12)
		const scope = { workspace_id: "ws_pages", session_id: "session", agent_id: "agent" }
		try {
			const store = makeTenantStore(sql, () => at)
			const budget = {
				workspace_id: scope.workspace_id,
				name: "Spend",
				scope_kind: "workspace" as const,
				scope_resource_id: "",
				metric: "total_spend_micro_usd" as const,
				window_kind: "lifetime" as const,
				soft_limit: 0,
				hard_limit: 100,
				action: "alert" as const,
				period_key: "lifetime",
				now_ms: at,
			}
			for (let i = 1; i < position; i++) {
				expect(
					store.createWorkspaceBudget({
						...budget,
						id: "bdg_" + String(i).padStart(3, "0"),
						metric: "machine_ms",
					}).ok,
				).toBe(true)
			}
			store.createWorkspaceBudget({ ...budget, id: "bdg_paused" })
			store.pauseWorkspaceBudget("bdg_paused", scope.workspace_id)
			store.createWorkspaceBudget({ ...budget, id: "bdg_z", action: "block" })
			store.createWorkspaceBudget({ ...budget, id: "bdg_zz" })
			store.createWorkspaceBudget({ ...budget, id: "bdg_zzz", metric: "machine_ms" })
			const input = {
				...scope,
				now_ms: at,
				request_id: "one",
				total_tokens: 1,
				cost_micro_usd: 200,
				record_spend: true,
				check_runaway: true,
				max_count: 100,
			}
			const result = store.settleWorkspaceBudgets(input)
			expect(result.recorded_budget_ids).toEqual(["bdg_z", "bdg_zz"])
			expect(result.runaway).toBe(true)
			expect(result.alerts.map((a) => a.budget_id)).toEqual(["bdg_z", "bdg_zz"])
			expect(store.workspaceBudgetAdmission(scope)).toBe("blocked")
			expect(
				store.settleWorkspaceBudgets({ ...input, record_spend: false, max_count: 2 }).runaway,
			).toBe(true)
			expect(
				store.recordUsageSettlement({
					...scope,
					id: "one",
					model: "model",
					input_tokens: 1,
					output_tokens: 0,
					total_tokens: 1,
					cost_micro_usd: 200,
					occurred_at_ms: at,
				}),
			).toMatchObject({ recorded_budget_ids: [], alerts: result.alerts })
			expect(store.getWorkspaceBudget("bdg_z")?.spent_units).toBe(200)
			const time = {
				...scope,
				id: "time",
				meter: "machine" as const,
				duration_ms: 5,
				occurred_at_ms: at,
			}
			expect(store.recordTimeUsage(time).recorded_budget_ids).toHaveLength(position)
			expect(store.recordTimeUsage(time).recorded_budget_ids).toEqual([])
			expect(store.getWorkspaceBudget("bdg_zzz")?.spent_units).toBe(5)
		} finally {
			close()
		}
	},
)

it("replays unpriced usage once without rolling back a newer block or undoing a reset", () => {
	const { sql, close } = makeTestDoSql()
	const now = Date.UTC(2026, 11, 12)
	const scope = { workspace_id: "ws_price", agent_id: "agent", session_id: "A" }
	const budget = {
		id: "bdg_price",
		workspace_id: scope.workspace_id,
		name: "Spend",
		scope_kind: "workspace" as const,
		scope_resource_id: "",
		metric: "total_spend_micro_usd" as const,
		window_kind: "daily" as const,
		soft_limit: 0,
		hard_limit: 100,
		action: "block" as const,
		period_key: "2026-12-11",
		now_ms: now - 100,
	}
	try {
		let store = makeTenantStore(sql, () => now)
		expect(store.createWorkspaceBudget(budget).ok).toBe(true)
		const deliver = (id: string, at = now, unpriced = true, cost = 0) =>
			store.recordUsageSettlement({
				...scope,
				id,
				actor: null,
				model: "model",
				input_tokens: 1,
				output_tokens: 1,
				total_tokens: 2,
				cost_micro_usd: cost,
				unpriced,
				occurred_at_ms: at,
			})
		const admission = (session_id: string, now_ms = now) =>
			store.workspaceBudgetAdmission({ ...scope, session_id, now_ms })
		deliver("one")
		deliver("one")
		expect(store.listUsageLedgerRows({ workspace_id: scope.workspace_id }).totals).toMatchObject({
			requests: 1,
			unpriced_requests: 1,
		})
		expect(admission("B")).toBe("unpriced")
		deliver("late", now - 1)
		expect(admission("A")).toBe("unpriced")
		expect(admission("B", now + 86_400_000)).toBe("guarded")
		expect(store.updateWorkspaceBudget({ ...budget, hard_limit: 200, now_ms: now }).ok).toBe(true)
		store = makeTenantStore(sql, () => now)
		deliver("one")
		deliver("delayed", now - 2)
		deliver("zero", now, false)
		deliver("money", now - 1, false, 5)
		expect(store.getWorkspaceBudget(budget.id)?.spent_units).toBe(5)
		expect(admission("B")).toBe("guarded")
		deliver("two")
		expect(admission("B")).toBe("unpriced")
		store.pauseWorkspaceBudget(budget.id, scope.workspace_id, now)
		expect(admission("A")).toBe("open")
		store.resumeWorkspaceBudget(budget.id, scope.workspace_id, now)
		deliver("two")
		expect(admission("B")).toBe("guarded")
		deliver("three")
		expect(admission("A")).toBe("unpriced")
	} finally {
		close()
	}
})

it("records everything an Automation uses, by kind and in a fixed order", () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeTenantStore(sql, () => 1)
		const claim = {
			automation_id: "auto_1",
			workspace_id: "ws_1",
			agent_ids: ["agent_1", "", "agent_1"],
			environment_ids: ["env_1"],
			agent_versions: ["agent_1@2"],
			artifact_ids: ["art_1"],
			saved: ["agent_1", "env_1", "art_1"],
			memory_stores: [
				{ id: "mem_read", read_only: true, saved: true },
				{ id: "mem_written", read_only: false, saved: true },
			],
		}
		expect(store.claimAutomationResourceRefs(claim)).toEqual({ status: "ok" })
		expect(store.claimAutomationResourceRefs(claim)).toEqual({ status: "ok" })
		expect(
			Array.from(
				sql.exec("SELECT resource_kind, resource_id FROM automation_resource_refs ORDER BY rowid"),
				(row) => [row["resource_kind"], row["resource_id"]],
			),
		).toEqual([
			["agent", "agent_1"],
			["environment", "env_1"],
			["agent_version", "agent_1@2"],
			["artifact", "art_1"],
			["memory_store_read", "mem_read"],
			["memory_store", "mem_written"],
		])
	} finally {
		close()
	}
})
