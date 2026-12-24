import { expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { previousReleaseCalls } from "../src/Tenant/PreviousRelease.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const WORKSPACE = "ws_acme"

it("lists a memory store page by page for an API Worker of the release before", () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeTenantStore(sql)
		for (const id of ["memstore_a", "memstore_b"]) {
			store.createMemoryStoreV2({
				id,
				workspace_id: WORKSPACE,
				name: id,
				description: "",
				metadata_json: "{}",
			})
			for (const path of ["/b.md", "/a.md", "/c.md"]) {
				store.writeMemoryV2({
					id: `mem_${id}_${path[1]}`,
					workspace_id: WORKSPACE,
					memory_store_id: id,
					path,
					content: `${id} ${path}`,
					content_sha256: "0".repeat(64),
					content_size_bytes: 1,
					precondition: { type: "if_not_exists" },
					max_memories: 10,
				})
			}
		}
		store.deleteMemoryV2({ memory_store_id: "memstore_a", path: "/b.md" })
		const calls = previousReleaseCalls(() => sql)
		const page = (after_path?: string) =>
			Effect.runSync(
				calls.listMemoriesV2({
					memory_store_id: "memstore_a",
					limit: 1,
					...(after_path === undefined ? {} : { after_path }),
				}),
			)
		expect(page()).toMatchObject({
			data: [{ path: "/a.md", content: "memstore_a /a.md" }],
			next_after_path: "/a.md",
		})
		expect(page("/a.md")).toMatchObject({ data: [{ path: "/c.md" }], next_after_path: null })
	} finally {
		close()
	}
})

it("stops the budgets that cover a request of unknown price, and no other", () => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeTenantStore(sql)
		const budget = (
			id: string,
			action: "block" | "alert",
			scope_kind: "workspace" | "agent",
			scope_resource_id: string,
		) =>
			store.createWorkspaceBudget({
				id,
				workspace_id: WORKSPACE,
				name: id,
				scope_kind,
				scope_resource_id,
				metric: "total_spend_micro_usd",
				window_kind: "lifetime",
				soft_limit: 0,
				hard_limit: 1_000_000,
				action,
				period_key: "lifetime",
				now_ms: 1,
			})
		budget("bdg_all", "block", "workspace", "")
		budget("bdg_alert", "alert", "workspace", "")
		budget("bdg_other", "block", "agent", "agent_other")
		Effect.runSync(
			previousReleaseCalls(() => sql).markWorkspaceBudgetsUnpriced({
				workspace_id: WORKSPACE,
				agent_id: "agent_1",
				session_id: "sess_1",
			}),
		)
		const stopped = ["bdg_all", "bdg_alert", "bdg_other"].filter(
			(id) => store.getWorkspaceBudget(id)?.unpriced_period_key !== "",
		)
		expect(stopped).toEqual(["bdg_all"])
	} finally {
		close()
	}
})
