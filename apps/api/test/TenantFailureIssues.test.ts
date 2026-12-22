import { describe, expect, it } from "vitest"
import type { TenantRunIndexRecord } from "../src/Tenant/TenantRunIndex.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const hour = 60 * 60 * 1000

const failed = (id: string, finishedAt: number, fields: Partial<TenantRunIndexRecord> = {}) => ({
	id,
	workspace_id: "ws_1",
	session_id: `sess_${id}`,
	agent_id: "agnt_a",
	agent_version: 1,
	turn: 1,
	status: "failed",
	stop_reason: "retries_exhausted",
	error_type: "model_overloaded_error",
	actor: null,
	cost_micro_usd: 0,
	input_tokens: 0,
	output_tokens: 0,
	tool_calls: 0,
	started_at: finishedAt - 1000,
	finished_at: finishedAt,
	first_token_ms: null,
	first_tool_ms: null,
	handoff_candidate: null,
	...fields,
})

describe("Failure issues", () => {
	it.each(["123", "132", "213", "231", "312", "321"])(
		"opens once for delivery order %s",
		(order) => {
			const { sql, close } = makeTestDoSql()
			try {
				const tenant = makeTenantStore(sql, () => 0)
				const list = () => tenant.listFailureIssues({ workspace_id: "ws_1" }, null, 10).data
				for (const n of order) {
					tenant.recordRunIndex(failed("r" + n, Number(n) * hour), 4 * hour)
				}
				const issues = list()
				expect(issues).toMatchObject([
					{
						status: "open",
						occurrences: 3,
						first_seen_at: hour,
						last_seen_at: 3 * hour,
						examples: [{ run_id: "r3" }, { run_id: "r2" }, { run_id: "r1" }],
					},
				])
				tenant.recordRunIndex(failed("r1", hour), 5 * hour)
				expect(list()).toEqual(issues)
			} finally {
				close()
			}
		},
	)

	it.each([
		[40, 1, 2, 3],
		[1, 2, 3, 40],
		[40, 3, 1, 2],
	])("keeps the newest outlier when %i is delivered first", (...order) => {
		const { sql, close } = makeTestDoSql()
		try {
			const tenant = makeTenantStore(sql, () => 0)
			const list = () => tenant.listFailureIssues({ workspace_id: "ws_1" }, null, 10).data
			const deliver = () => {
				for (const n of order) {
					tenant.recordRunIndex(failed("r" + n, n * hour), 41 * hour)
				}
			}
			deliver()
			const issues = list()
			expect(issues).toMatchObject([
				{
					first_seen_at: hour,
					last_seen_at: 40 * hour,
					occurrences: 4,
					examples: [{ run_id: "r40" }, { run_id: "r3" }, { run_id: "r2" }, { run_id: "r1" }],
				},
			])
			deliver()
			expect(list()).toEqual(issues)
		} finally {
			close()
		}
	})
	it("counts ties by ID but excludes the exact day boundary", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const tenant = makeTenantStore(sql, () => 0)
			const list = () => tenant.listFailureIssues({ workspace_id: "ws_1" }, null, 10).data
			for (const [id, n] of [
				["a", 1],
				["c", 25],
				["b", 13],
			] as const) {
				tenant.recordRunIndex(failed(id, n * hour), 26 * hour)
			}
			expect(list()).toEqual([])
			for (const id of ["z", "x", "y"]) {
				tenant.recordRunIndex(failed(id, 51 * hour), 52 * hour)
			}
			expect(list()).toMatchObject([
				{ first_seen_at: 51 * hour, last_seen_at: 51 * hour, occurrences: 6 },
			])
		} finally {
			close()
		}
	})

	it("open on the third failure within a day, per agent version and error type, and not for failures further apart", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const tenant = makeTenantStore(sql, () => 0)
			const list = () => tenant.listFailureIssues({ workspace_id: "ws_1" }, null, 10).data
			const start = 100 * 24 * hour
			tenant.recordRunIndex(failed("r1", start), start)
			tenant.recordRunIndex(failed("r2", start + 20 * hour), start + 20 * hour)
			tenant.recordRunIndex(failed("r3", start + 30 * hour), start + 30 * hour)
			expect(list()).toEqual([])

			tenant.recordRunIndex(failed("v2", start + 31 * hour, { agent_version: 2 }), start)
			tenant.recordRunIndex(failed("other", start + 31 * hour, { error_type: "tool_error" }), start)
			tenant.recordRunIndex(failed("ok", start + 31 * hour, { status: "completed" }), start)
			expect(list()).toEqual([])

			tenant.recordRunIndex(failed("r4", start + 32 * hour), start + 32 * hour)
			expect(list()).toMatchObject([
				{
					agent_version: 1,
					error_type: "model_overloaded_error",
					status: "open",
					occurrences: 4,
					first_seen_at: start + 20 * hour,
					last_seen_at: start + 32 * hour,
					examples: [{ run_id: "r4" }, { run_id: "r3" }, { run_id: "r2" }, { run_id: "r1" }],
				},
			])
		} finally {
			close()
		}
	})

	it("reopen a resolved issue only for a failure after it was resolved", () => {
		const { sql, close } = makeTestDoSql()
		try {
			const tenant = makeTenantStore(sql, () => 0)
			for (const n of [1, 2, 3]) {
				tenant.recordRunIndex(failed(`r${n}`, n * hour), n * hour)
			}
			const [issue] = tenant.listFailureIssues({ workspace_id: "ws_1" }, null, 10).data
			const id = issue?.id ?? ""
			tenant.updateFailureIssue("ws_1", id, { status: "resolved", note: "Fixed." }, 10 * hour)
			expect(
				tenant.updateFailureIssue("ws_2", id, { status: "open", note: null }, 11 * hour),
			).toEqual({ type: "not_found" })
			for (const [change, expected] of [
				[{}, "Fixed."],
				[{ note: null }, null],
				[{ note: "Fixed." }, "Fixed."],
			] as const) {
				expect(
					tenant.updateFailureIssue("ws_1", id, { status: "resolved", ...change }, 11 * hour),
				).toMatchObject({
					type: "updated",
					issue: { resolution_note: expected, status_changed_at: 10 * hour },
				})
			}
			tenant.recordRunIndex(failed("late_delivery", 5 * hour), 11 * hour)
			expect(tenant.getFailureIssue("ws_1", id)).toMatchObject({ status: "resolved" })
			tenant.recordRunIndex(failed("after", 12 * hour), 12 * hour)
			expect(tenant.getFailureIssue("ws_1", id)).toMatchObject({
				status: "open",
				resolution_note: "Fixed.",
				status_changed_at: 12 * hour,
			})
			tenant.deleteUsageLedgerRowsByWorkspace("ws_1")
			expect(tenant.getFailureIssue("ws_1", id)).toBeNull()
		} finally {
			close()
		}
	})
})

it("loads retained examples for a page in bounded statements across ties and workspaces", () => {
	const { sql, close } = makeTestDoSql()
	try {
		let calls = 0
		const tenant = makeTenantStore(
			{
				...sql,
				exec: (query, ...args) => {
					calls += 1
					return sql.exec(query, ...args)
				},
			},
			() => 0,
		)
		for (let agent = 0; agent <= 100; agent += 1) {
			for (let i = 0; i < (agent === 0 ? 7 : 3); i += 1) {
				tenant.recordRunIndex(
					failed("r" + agent + "_" + i, hour, {
						workspace_id: agent === 100 ? "ws_2" : "ws_1",
						agent_id: "a" + (agent % 100),
					}),
					hour,
				)
			}
		}
		sql.exec("DELETE FROM runs_index WHERE agent_id='a1'")
		const filter = { workspace_id: "ws_1" }
		calls = 0
		const first = tenant.listFailureIssues(filter, null, 1)
		const small = calls
		calls = 0
		const full = tenant.listFailureIssues(filter, null, 100)
		const large = calls
		expect(full.data).toHaveLength(100)
		expect(full.next).toBeNull()
		expect(full.data).toEqual([
			...first.data,
			...tenant.listFailureIssues(filter, first.next, 99).data,
		])
		expect(full.data).toEqual(full.data.map(({ id }) => tenant.getFailureIssue("ws_1", id)))
		expect(full.data.find((row) => row.agent_id === "a0")).toMatchObject({
			occurrences: 7,
			examples: [6, 5, 4, 3, 2].map((n) => ({ run_id: "r0_" + n })),
		})
		expect(full.data.find((row) => row.agent_id === "a1")).toMatchObject({
			occurrences: 0,
			examples: [],
		})
		const id = first.data[0]?.id
		if (id === undefined) {
			throw new Error("Missing first issue")
		}
		tenant.updateFailureIssue("ws_1", id, { status: "ignored", note: null }, hour)
		expect(
			tenant.listFailureIssues({ ...filter, status: "ignored" }, null, 100).data,
		).toMatchObject([{ id }])
		expect([small, large]).toEqual([1, 1])
	} finally {
		close()
	}
})
