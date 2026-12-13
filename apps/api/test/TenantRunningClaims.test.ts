import { describe, expect, it } from "vitest"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const WORKSPACE = "ws_acme"

const sessionRow = (id: string, status: string, seq: number) => ({
	kind: "session",
	id,
	workspace_id: WORKSPACE,
	created_at: 1,
	agent_id: "agent_1",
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
	session_status: status,
	session_status_seq: seq,
	session_requires_action: 0,
})

describe("running-session claims folded into readTurnContext", () => {
	it("counts listed and just-claimed sessions, and drops claims once their sync lands, they are released, or they expire", () => {
		const { sql, close } = makeTestDoSql()
		let clock = 1000
		try {
			const store = makeTenantStore(sql, () => clock)
			store.recordListingRows(
				["s1", "s2", "s3"].map((id) => sessionRow(id, "idle", 1)),
				[],
			)
			const claim = (id: string, limit = 2) =>
				store.readTurnContext({
					workspace_id: WORKSPACE,
					agent_id: "agent_1",
					agent_version: 1,
					environment_id: "env_1",
					include_workspace_paused: false,
					webhook_limit: null,
					claim_running: { session_id: id, seq: clock, limit },
					now_ms: clock,
				})

			expect(claim("s1")).toMatchObject({
				concurrency_limited: null,
				running_claim_seq: 1000,
				running_at_limit: false,
			})
			expect(claim("s1")).toMatchObject({ concurrency_limited: null, running_claim_seq: 1000 })
			expect(claim("s2")).toMatchObject({ concurrency_limited: null, running_at_limit: true })
			expect(claim("s3")).toMatchObject({ concurrency_limited: 2, running_claim_seq: null })

			clock += 10
			store.recordListingRows([sessionRow("s1", "running", clock)], [])
			expect(claim("s1")).toMatchObject({ concurrency_limited: null, running_claim_seq: null })
			expect(claim("s3")).toMatchObject({ concurrency_limited: 2 })

			clock += 10
			store.recordListingRows([sessionRow("s1", "idle", clock)], [])
			expect(claim("s3")).toMatchObject({ concurrency_limited: null, running_claim_seq: clock })

			store.releaseRunningClaim({ session_id: "s3", seq: clock })
			expect(claim("s1")).toMatchObject({ concurrency_limited: null })
			expect(claim("s3")).toMatchObject({ concurrency_limited: 2 })

			clock += 60_000
			expect(claim("s3")).toMatchObject({ concurrency_limited: null })
			expect(claim("s3", 1)).toMatchObject({ concurrency_limited: null })
			expect(claim("unlisted", 1)).toMatchObject({
				concurrency_limited: null,
				running_claim_seq: null,
			})
		} finally {
			close()
		}
	})
})
