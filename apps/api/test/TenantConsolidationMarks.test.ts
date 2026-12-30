import { describe, expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import type { TenantListingUpsertRow } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const session = (
	id: string,
	created_at: number,
	fields: Partial<TenantListingUpsertRow> = {},
): TenantListingUpsertRow => ({
	kind: "session",
	id,
	workspace_id: "ws_1",
	created_at,
	agent_id: "agnt_notes",
	status: 0,
	resource_created_at: null,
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
	session_status_seq: 10,
	session_requires_action: 0,
	...fields,
})

const notes = { memory_store_id: "memstore_notes", path: "/notes.md" }
const write = (content: string, precondition: { readonly type: "if_not_exists" }) => ({
	id: "mem_notes",
	workspace_id: "ws_1",
	...notes,
	content,
	content_sha256: content.length.toString(16).padStart(64, "0"),
	content_size_bytes: content.length,
	precondition,
	max_memories: 100,
	now_ms: 2000,
})

describe("memory consolidation marks", () => {
	it("lists an agent's settled sessions past their marks, and moves the marks only with the notes write", () => {
		const testSql = makeTestDoSql()
		try {
			const store = makeTenantStore(testSql.sql, () => 1000)
			expect(
				store.createMemoryStoreV2({
					id: notes.memory_store_id,
					workspace_id: "ws_1",
					name: "Notes",
					description: "",
					metadata_json: "{}",
				}).status,
			).toBe("created")
			store.recordListingRows(
				[
					session("sesn_a", 1000),
					session("sesn_b", 2000, { session_status: "terminated", session_status_seq: 20 }),
					session("sesn_running", 3000, { session_status: "running" }),
					session("sesn_other_agent", 4000, { agent_id: "agnt_else" }),
					session("sesn_archived", 5000, { status: 2 }),
				],
				[],
			)
			const sources = () =>
				store.consolidationSources({
					workspace_id: "ws_1",
					agent_id: "agnt_notes",
					...notes,
					limit: 10,
				})
			expect(sources()).toEqual([
				{ session_id: "sesn_a", status_seq: 10, after_seq: 0 },
				{ session_id: "sesn_b", status_seq: 20, after_seq: 0 },
			])

			expect(
				store.commitConsolidation({
					...notes,
					write: write("first", { type: "if_not_exists" }),
					marks: [{ session_id: "sesn_a", event_seq: 7, status_seq: 10 }],
				}).status,
			).toBe("written")
			expect(sources()).toEqual([{ session_id: "sesn_b", status_seq: 20, after_seq: 0 }])

			expect(
				store.commitConsolidation({
					...notes,
					write: write("again", { type: "if_not_exists" }),
					marks: [{ session_id: "sesn_b", event_seq: 9, status_seq: 20 }],
				}).status,
			).toBe("precondition_failed")
			expect(sources()).toEqual([{ session_id: "sesn_b", status_seq: 20, after_seq: 0 }])

			expect(
				store.commitConsolidation({
					...notes,
					write: null,
					marks: [{ session_id: "sesn_b", event_seq: 9, status_seq: 20 }],
				}),
			).toEqual({ status: "marked" })
			expect(sources()).toEqual([])

			store.recordListingRows([session("sesn_a", 1000, { session_status_seq: 30 })], [])
			expect(sources()).toEqual([{ session_id: "sesn_a", status_seq: 30, after_seq: 7 }])
			store.commitConsolidation({
				...notes,
				write: null,
				marks: [{ session_id: "sesn_a", event_seq: 3, status_seq: 30 }],
			})
			expect(sources()).toEqual([])
			store.recordListingRows([session("sesn_a", 1000, { session_status_seq: 40 })], [])
			expect(sources()).toEqual([{ session_id: "sesn_a", status_seq: 40, after_seq: 7 }])
		} finally {
			testSql.close()
		}
	})
})

it("continues after a marked Session even with tied times and returns to a changed earlier Session", () => {
	const testSql = makeTestDoSql()
	try {
		const store = makeTenantStore(testSql.sql, () => 1000)
		store.recordListingRows(
			[session("sesn_a", 1000), session("sesn_c", 1000), session("sesn_b", 1000)],
			[],
		)
		const input = { workspace_id: "ws_1", agent_id: "agnt_notes", ...notes, limit: 2 }
		const first = store.consolidationSources(input)
		expect(first.map((row) => row.session_id)).toEqual(["sesn_a", "sesn_b"])
		store.commitConsolidation({
			...notes,
			write: null,
			marks: first.map((row) => ({ ...row, event_seq: 5 })),
		})
		store.recordListingRows([session("sesn_a", 1000, { session_status_seq: 11 })], [])
		expect(store.consolidationSources({ ...input, after_session_id: "sesn_b" })).toEqual([
			{ session_id: "sesn_c", status_seq: 10, after_seq: 0 },
		])
		expect(store.consolidationSources({ ...input, after_session_id: "sesn_missing" })).toEqual(
			store.consolidationSources(input),
		)
		expect(store.consolidationSources(input)[0]).toEqual({
			session_id: "sesn_a",
			status_seq: 11,
			after_seq: 5,
		})
	} finally {
		testSql.close()
	}
})
