import { describe, expect, it } from "vitest"
import {
	AUDIT_RETENTION_MS,
	makeTenantStore,
	parseTenantApiKey,
	sha256Hex,
} from "../src/Tenant/TenantStore.ts"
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
			expect(verified).toMatchObject({ id: "key_1", name: "CI Key", lastUsedAt: 10_000 })

			clock = 20_001
			expect(store.verifyApiKeyHash(hash)).toBeNull()

			clock = 15_000
			expect(store.revokeApiKey("key_1")).toBe(true)
			expect(store.verifyApiKeyHash(hash)).toBeNull()
		} finally {
			close()
		}
	})

	it("manages versioned agents, default environment, paginated sessions, and 30d audit retention", () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1_000_000
		try {
			const store = makeTenantStore(sql, () => clock)
			const defaultEnv = store.ensureDefaultEnvironment("ws_acme")
			expect(defaultEnv.id).toBe("env_default_ws_acme")
			expect(store.ensureDefaultEnvironment("ws_acme").id).toBe(defaultEnv.id)

			const v1 = store.putAgent({
				id: "agnt_1",
				name: "Coder",
				harness: "claude-code",
				model: "anthropic/claude-sonnet-4-5",
				configJson: '{"system":"v1"}',
			})
			expect(v1.latestVersion).toBe(1)
			clock += 100
			const v2 = store.putAgent({
				id: "agnt_1",
				name: "Coder v2",
				harness: "claude-code",
				model: "anthropic/claude-sonnet-4-5",
				configJson: '{"system":"v2"}',
			})
			expect(v2.latestVersion).toBe(2)
			expect(store.getAgentVersion("agnt_1", 1)?.configJson).toBe('{"system":"v1"}')
			expect(store.getAgentVersion("agnt_1", 2)?.configJson).toBe('{"system":"v2"}')

			for (let i = 0; i < 5; i += 1) {
				clock += 10
				store.createSessionIndex({
					id: `sess_${i}`,
					agentId: "agnt_1",
					environmentId: defaultEnv.id,
					...(i === 2 ? { reuseKey: "daily-triage" } : {}),
				})
			}
			const page1 = store.listSessionsIndex({ limit: 3 })
			expect(page1.data.map((s) => s.id)).toEqual(["sess_4", "sess_3", "sess_2"])
			expect(page1.nextCursor).not.toBeNull()
			const page2 = store.listSessionsIndex({ limit: 3, cursor: page1.nextCursor! })
			expect(page2.data.map((s) => s.id)).toEqual(["sess_1", "sess_0"])
			expect(page2.nextCursor).toBeNull()

			expect(store.findActiveSessionByReuseKey("daily-triage")?.id).toBe("sess_2")
			expect(
				store.syncSessionStatus({
					sessionId: "sess_2",
					status: "running",
					turn: 3,
					syncedAt: clock + 50,
				}),
			).toBe(true)
			expect(store.getSessionIndex("sess_2")).toMatchObject({ status: "running", turn: 3 })
			// Out-of-order stale sync is ignored.
			store.syncSessionStatus({
				sessionId: "sess_2",
				status: "idle",
				turn: 1,
				syncedAt: clock + 10,
			})
			expect(store.getSessionIndex("sess_2")).toMatchObject({ status: "running", turn: 3 })

			// 30-day audit retention cap.
			store.appendAuditEvent({
				id: "aud_old",
				actor: "key_1",
				action: "session.create",
				resourceKind: "session",
				resourceId: "sess_0",
				createdAt: 1000,
			})
			store.appendAuditEvent({
				id: "aud_recent",
				actor: "key_1",
				action: "session.create",
				resourceKind: "session",
				resourceId: "sess_4",
				createdAt: AUDIT_RETENTION_MS + 5000,
			})
			expect(store.pruneAuditEvents(AUDIT_RETENTION_MS + 10_000)).toBe(1)
			expect(store.listAuditEvents().map((e) => e.id)).toEqual(["aud_recent"])
		} finally {
			close()
		}
	})

	it("handles 50 concurrent session settlements idempotently and identifies runaway sessions at 2x budget", () => {
		const { sql, close } = makeTestDoSql()
		const baseNow = Date.UTC(2026, 11, 11, 12, 0, 0)
		try {
			const store = makeTenantStore(sql, () => baseNow)
			const env = store.ensureDefaultEnvironment("ws_fanin")
			store.putBudget({
				id: "bdg_workspace",
				scopeKind: "workspace",
				scopeResourceId: "ws_fanin",
				metric: "cost_micro_usd",
				windowKind: "daily",
				hardLimit: 1000,
				action: "block",
			})

			for (let i = 0; i < 50; i += 1) {
				store.createSessionIndex({
					id: `sess_fan_${i}`,
					agentId: "agnt_1",
					environmentId: env.id,
				})
				store.syncSessionStatus({
					sessionId: `sess_fan_${i}`,
					status: "running",
					turn: 1,
					syncedAt: baseNow + 1,
				})
			}

			// First 25 sessions settle 30 micro_usd each -> 750 < 1000 limit (not blocked).
			const batch1 = Array.from({ length: 25 }, (_, i) => ({
				requestId: `req_${i}`,
				sessionId: `sess_fan_${i}`,
				agentId: "agnt_1",
				model: "anthropic/claude-sonnet-4-5",
				inputTokens: 100,
				outputTokens: 50,
				costMicroUsd: 30,
				settledAt: baseNow + 10 + i,
			}))
			const r1 = store.settleUsageBatch(batch1)
			expect(r1).toEqual({
				appliedCount: 25,
				deduplicatedCount: 0,
				blockedBudgetIds: [],
				runawayBudgetIds: [],
				sessionsToStop: [],
			})
			expect(
				store.isBlockedByBudget({ agentId: "agnt_1", sessionId: "sess_fan_0", nowMs: baseNow }),
			).toBe(false)

			// Replaying batch1 is 100% idempotent (zero double-counting).
			const replay = store.settleUsageBatch(batch1)
			expect(replay.appliedCount).toBe(0)
			expect(replay.deduplicatedCount).toBe(25)

			// Next 25 sessions settle 60 micro_usd each -> total 750 + 1500 = 2250 >= 2x (2000) -> blocked + runaway stop signal for all 50 active sessions!
			const batch2 = Array.from({ length: 25 }, (_, i) => ({
				requestId: `req_${25 + i}`,
				sessionId: `sess_fan_${25 + i}`,
				agentId: "agnt_1",
				model: "anthropic/claude-sonnet-4-5",
				inputTokens: 200,
				outputTokens: 100,
				costMicroUsd: 60,
				settledAt: baseNow + 100 + i,
			}))
			const r2 = store.settleUsageBatch(batch2)
			expect(r2.appliedCount).toBe(25)
			expect(r2.blockedBudgetIds).toEqual(["bdg_workspace"])
			expect(r2.runawayBudgetIds).toEqual(["bdg_workspace"])
			expect(r2.sessionsToStop).toHaveLength(50)
			expect(store.usageTotals()).toEqual({
				requests: 50,
				totalTokens: 25 * 150 + 25 * 300,
				costMicroUsd: 2250,
				unpricedRequests: 0,
			})
			expect(
				store.isBlockedByBudget({ agentId: "agnt_1", sessionId: "sess_fan_0", nowMs: baseNow }),
			).toBe(true)
		} finally {
			close()
		}
	})
})
