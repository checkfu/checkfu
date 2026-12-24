import { expect, it } from "vitest"
import { applyMigrations } from "../src/Sqlite/Migrations.ts"
import { sqlAll } from "../src/Sqlite/SqlStorage.ts"
import { makeTenantEvalStore } from "../src/Tenant/TenantEvalStore.ts"
import { TENANT_MIGRATIONS } from "../src/Tenant/TenantMigrations.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

it("keeps nothing of a deleted set but the sessions its cases ran in", () => {
	const { sql, close } = makeTestDoSql()
	try {
		applyMigrations(sql, TENANT_MIGRATIONS)
		const store = makeTenantEvalStore(sql, () => 1000)
		for (const id of ["evalset_gone", "evalset_kept"]) {
			store.createEvalSet({
				workspace_id: "wrkspc_a",
				id,
				name: `private name ${id}`,
				case_count: 1,
				body_json: `{"cases":["private case ${id}"]}`,
			})
			store.createEvalRun({
				workspace_id: "wrkspc_a",
				id: `evalrun_${id}`,
				eval_set_id: id,
				eval_set_version: 1,
				agent_id: "agent_a",
				agent_version: 1,
				system_override: `private system ${id}`,
				cases_json: JSON.stringify([
					{
						_tag: "Started",
						case_id: `private ${id}`,
						session_id: `sess_${id}`,
						event_id: "sevt_1",
					},
				]),
				created_at: 1000,
			})
		}
		expect(store.deleteEvalSet("wrkspc_other", "evalset_gone")).toBe(false)
		expect(store.deleteEvalSet("wrkspc_a", "evalset_gone")).toBe(true)
		// a run that settles after its set is deleted must not bring the reply back
		store.completeEvalRun({
			workspace_id: "wrkspc_a",
			id: "evalrun_evalset_gone",
			completed_at: 2000,
			results_json: '["private reply evalset_gone"]',
		})
		const stored = JSON.stringify(
			["eval_sets", "eval_set_versions", "eval_runs"].map((table) =>
				sqlAll(sql, `SELECT * FROM ${table}`),
			),
		)
		expect(stored).not.toMatch(/private[^"]* evalset_gone/u)
		expect(stored).toContain("sess_evalset_gone")
		expect(stored).toContain("private case evalset_kept")
	} finally {
		close()
	}
})
