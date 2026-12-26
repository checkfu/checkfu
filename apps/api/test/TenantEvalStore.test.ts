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
		const run = (id: string, set: string) =>
			store.createEvalRun({
				workspace_id: "wrkspc_a",
				id,
				eval_set_id: set,
				eval_set_version: 1,
				agent_id: "agent_a",
				agent_version: 1,
				system_override: `private system ${set}`,
				cases_json: JSON.stringify([
					{
						_tag: "Started",
						case_id: `private ${set}`,
						session_id: `sess_${id}`,
						event_id: "sevt_1",
					},
				]),
				created_at: 1000,
			})
		for (const id of ["evalset_gone", "evalset_kept"]) {
			store.createEvalSet({
				workspace_id: "wrkspc_a",
				id,
				name: `private name ${id}`,
				case_count: 1,
				body_json: `{"cases":["private case ${id}"]}`,
			})
			run(`evalrun_${id}`, id)
		}
		expect(store.deleteEvalSet("wrkspc_other", "evalset_gone")).toBe(false)
		expect(store.deleteEvalSet("wrkspc_a", "evalset_gone")).toBe(true)
		// a run whose cases were still being launched when its set was deleted is recorded after it
		run("evalrun_late", "evalset_gone")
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
		expect(stored).toContain("sess_evalrun_evalset_gone")
		expect(stored).toContain("sess_evalrun_late")
		expect(store.getEvalRun("wrkspc_a", "evalrun_late")).toMatchObject({
			system_override: null,
			completed_at: 1000,
		})
		expect(stored).toContain("private case evalset_kept")
	} finally {
		close()
	}
})

it("lists runs with what their totals need, and without the replies and grades", () => {
	const { sql, close } = makeTestDoSql()
	try {
		applyMigrations(sql, TENANT_MIGRATIONS)
		const store = makeTenantEvalStore(sql, () => 1000)
		store.createEvalSet({
			workspace_id: "wrkspc_a",
			id: "evalset_a",
			name: "Replies",
			case_count: 2,
			body_json: "{}",
		})
		for (const [index, id] of ["evalrun_done", "evalrun_running"].entries()) {
			store.createEvalRun({
				workspace_id: "wrkspc_a",
				id,
				eval_set_id: "evalset_a",
				eval_set_version: 1,
				agent_id: "agent_a",
				agent_version: 1,
				system_override: null,
				cases_json: "[]",
				created_at: 1000 + index,
			})
		}
		const result = { case_id: "a", passed: true, usage: { input_tokens: 3 }, latency_ms: null }
		const results_json = JSON.stringify([
			{ ...result, text: "a long reply", grades: [{ type: "rubric", passed: true, reason: null }] },
			{ ...result, case_id: "b", passed: null, text: null, grades: [] },
		])
		store.completeEvalRun({
			workspace_id: "wrkspc_a",
			id: "evalrun_done",
			completed_at: 2000,
			results_json,
		})
		const totals = [
			{ ...result, text: null, grades: [] },
			{ ...result, case_id: "b", passed: null, text: null, grades: [] },
		]
		const listed = store.listEvalRuns("wrkspc_a", "evalset_a", { limit: 10 })
		expect(listed.map((row) => row.results_json)).toEqual([null, JSON.stringify(totals)])
		expect(store.getEvalRun("wrkspc_a", "evalrun_done")?.results_json).toBe(results_json)
	} finally {
		close()
	}
})
