import { describe, expect, it } from "vitest"
import { makeTenantStore, parseTenantApiKey, sha256Hex } from "../src/Tenant/TenantStore.ts"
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
					const applied = store.recordWorkspaceBudgetSpend({
						budget_id: "bdg_workspace",
						workspace_id: "ws_fanin",
						request_id: `req_${idx}`,
						period_key: "2026-12-11",
						delta_units: cost,
						now_ms: at + i,
					})
					store.recordUsageLedgerRow({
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
					return applied
				})

			expect(settle(0, 25, 30, 100, 50, baseNow + 10).every(Boolean)).toBe(true)
			expect(store.isBlockedByWorkspaceBudget(scope)).toBe(false)
			expect(settle(0, 25, 30, 100, 50, baseNow + 50).some(Boolean)).toBe(false)
			expect(settle(25, 25, 60, 200, 100, baseNow + 100).every(Boolean)).toBe(true)
			expect(store.listUsageLedgerRows({ workspace_id: "ws_fanin" }).totals).toEqual({
				requests: 50,
				input_tokens: 7500,
				output_tokens: 3750,
				total_tokens: 11_250,
				cost_micro_usd: 2250,
			})
			expect(store.isBlockedByWorkspaceBudget(scope)).toBe(true)
			expect(store.isRunawayOverWorkspaceBudget(scope)).toBe(true)
		} finally {
			close()
		}
	})
})
