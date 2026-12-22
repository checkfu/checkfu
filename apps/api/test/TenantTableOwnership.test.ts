import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const API_SRC_ROOT = resolve(import.meta.dirname, "../src")

/** Legacy v1 tables dropped by TenantMigrations v8–v11 (replaced by v2/control-plane owners). */
const DROPPED_V1_TABLES = [
	"artifacts_meta",
	"artifact_versions",
	"site_access",
	"vaults_meta",
	"webhooks",
	"files_meta",
	"memory_stores_meta",
	"automations_meta",
	"erasure_jobs",
	"budgets",
	"usage_settled_ids",
	"usage_daily",
	"erasure_jobs_v2",
	"usage_session_daily",
	"tenant_meta",
	"agents",
	"agent_versions",
	"environments",
	"sessions_index",
	"audit_events",
] as const

/**
 * Exhaustive 1-to-1 ownership map for every live table in TenantDO after migrations.
 * Adding a new table requires assigning a single canonical owner here; duplicate generations
 * for the same resource are forbidden.
 */
const LIVE_TENANT_TABLE_OWNERS = {
	schema_meta: "migrations",
	alarm_jobs: "alarms",
	idempotency_keys: "idempotency",
	workspaces: "workspace",
	workspace_members: "workspace_member",
	workspace_invites: "workspace_invitation",
	workspace_byte_erasure: "workspace_byte_erasure",
	dashboard_sessions: "dashboard_session",
	oauth_grants: "oauth_grant",
	api_keys: "tenant_routed_api_key",
	named_api_keys: "workspace_named_api_key",
	agents_v2: "agent",
	agent_versions_v2: "agent_version",
	agent_directory: "agent_directory",
	admission_queue: "admission_queue",
	eval_sets: "eval_set",
	eval_set_versions: "eval_set_version",
	eval_runs: "eval_run",
	environments_v2: "environment",
	environment_directory: "environment_directory",
	artifacts_v2: "artifact",
	artifact_versions_v2: "artifact_version",
	artifact_directory: "artifact_directory",
	files_v2: "file",
	file_directory: "file_directory",
	memory_stores_v2: "memory_store",
	memories_v2: "memory",
	memory_store_directory: "memory_store_directory",
	session_directory: "session_directory",
	retired_sessions: "retired_session_cleanup",
	listing: "listing",
	session_listing_memory: "session_listing_memory",
	session_listing_vaults: "session_listing_vaults",
	automation_directory: "automation_directory",
	platform_targets: "platform_event_target",
	automation_resource_refs: "automation_resource_refs",
	vaults: "vault",
	vault_credentials: "vault_credential",
	vault_directory: "vault_directory",
	mcp_event_subscriptions: "mcp_event_subscription",
	mcp_event_subscription_directory: "mcp_event_subscription_directory",
	mcp_event_authorizations: "mcp_event_authorization",
	webhook_endpoints: "webhook_endpoint",
	webhook_directory: "webhook_directory",
	webhook_subscription_history: "webhook_subscription_history",
	webhook_outcome_dedup: "webhook_outcome_dedup",
	workspace_budgets: "workspace_budget",
	budget_spend_dedup: "budget_spend_dedup",
	budget_alerts: "budget_alert",
	usage_ledger: "usage_ledger",
	usage_day_totals: "usage_day_totals",
	usage_actor_day_totals: "usage_actor_day_totals",
	machine_usage: "machine_usage",
	runs_index: "run_index",
	goals: "goal",
	agent_profiles: "agent_profile",
	agent_experiments: "agent_experiment",
	experiment_sessions: "experiment_session",
	otel_exporters: "otel_exporter",
	history_stores: "history_store",
	failure_issues: "failure_issue",
	memory_consolidation_marks: "memory_consolidation",
	agent_usage: "agent_usage",
	storage_usage: "storage_usage",
	session_token_cutoffs: "session_token_cutoff",
	audit_records: "audit_record",
	audit_chain_head: "audit_chain_head",
} as const satisfies Readonly<Record<string, string>>

/** Legacy v1 TenantStore methods that must have zero production callers outside apps/api/src/Tenant/. */
const RETIRED_PROD_METHODS = [
	"createSessionIndex",
	"syncSessionStatus",
	"putAgent",
	"putEnvironment",
	"putBudget",
	"settleUsageBatch",
	"appendAuditEvent",
	"ensureTenant",
] as const

const collectTsFiles = (dir: string, acc: Array<string> = []): Array<string> => {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			collectTsFiles(full, acc)
		} else if (entry.name.endsWith(".ts")) {
			acc.push(full)
		}
	}
	return acc
}

describe("TenantDO table ownership", () => {
	it("drops every dead v1 table under migrations v8–v11 and assigns one owning table per live resource", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeTenantStore(sql)
			expect(store.migrationReport.currentVersion).toBeGreaterThanOrEqual(11)

			const tables = new Set(
				Array.from(sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'"), (row) =>
					String(row["name"]),
				),
			)
			for (const dropped of DROPPED_V1_TABLES) {
				expect(
					tables.has(dropped),
					`Retired table "${dropped}" must not exist after migrations`,
				).toBe(false)
			}

			const liveTables = [...tables].filter((name) => name !== "sqlite_sequence").sort()
			const expectedTables = Object.keys(LIVE_TENANT_TABLE_OWNERS).sort()
			expect(liveTables).toEqual(expectedTables)

			// Verify every resource owner is assigned to exactly one table (no duplicate generations).
			const owners = Object.values(LIVE_TENANT_TABLE_OWNERS)
			expect(new Set(owners).size).toBe(owners.length)
		} finally {
			close()
		}
	})

	it("forbids any SQL reads or writes to dropped v1 tables outside TenantMigrations.ts", () => {
		const files = collectTsFiles(API_SRC_ROOT)
		const violations: Array<string> = []

		for (const file of files) {
			const rel = relative(API_SRC_ROOT, file).replaceAll("\\", "/")
			if (rel === "Tenant/TenantMigrations.ts") {
				continue
			}
			const source = readFileSync(file, "utf8")
			for (const table of DROPPED_V1_TABLES) {
				const sqlRef = new RegExp(String.raw`\b(?:FROM|INTO|UPDATE|JOIN)\s+${table}\b`, "iu")
				if (sqlRef.test(source)) {
					violations.push(`${rel} references dropped v1 table "${table}"`)
				}
			}
		}

		expect(violations).toEqual([])
	})

	it("forbids production callers outside Tenant/ from invoking retired v1 shadow-write methods", () => {
		const files = collectTsFiles(API_SRC_ROOT)
		const violations: Array<string> = []

		for (const file of files) {
			const rel = relative(API_SRC_ROOT, file).replaceAll("\\", "/")
			if (rel.startsWith("Tenant/")) {
				continue
			}
			const source = readFileSync(file, "utf8")
			for (const method of RETIRED_PROD_METHODS) {
				const callPattern = new RegExp(String.raw`\.${method}\s*\(`, "u")
				if (callPattern.test(source)) {
					violations.push(`${rel} calls retired v1 TenantStore method ".${method}("`)
				}
			}
		}

		expect(violations).toEqual([])
	})
})
