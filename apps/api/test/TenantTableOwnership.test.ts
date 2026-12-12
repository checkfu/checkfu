import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const API_SRC_ROOT = resolve(import.meta.dirname, "../src")

/** Legacy v1 tables dropped by TenantMigrations v8–v10 (replaced by v2/control-plane owners). */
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
	"usage_session_daily",
	"tenant_meta",
	"agents",
	"agent_versions",
	"environments",
] as const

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
	it("drops all dead v1 metadata, usage, budget, agent, and environment tables under migrations v8–v10", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const store = makeTenantStore(sql)
			expect(store.migrationReport.currentVersion).toBeGreaterThanOrEqual(10)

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
