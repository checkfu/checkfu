import { AgentId } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { searchMembers } from "../src/Session/SharedHistory.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

it("selects the last fifty distinct member sessions and visits at most eight at once", async () => {
	const { sql, close } = makeTestDoSql()
	try {
		const tenant = makeTenantStore(sql)
		tenant.writeHistoryStore("ws", "reader", {
			name: "Notes",
			actor: "alice",
			members: [{ type: "agent", id: AgentId.make("agent_a") }],
		})
		for (let n = 0; n < 55; n++) {
			tenant.recordRunIndex(
				{
					id: "run_" + n,
					workspace_id: n === 54 ? "different" : "ws",
					session_id: n === 53 ? "reader" : "session_" + n,
					agent_id: n === 52 ? "agent_other" : "agent_a",
					agent_version: 1,
					turn: 1,
					status: "completed",
					stop_reason: null,
					error_type: null,
					actor: n === 51 ? "bob" : "alice",
					cost_micro_usd: 0,
					input_tokens: 0,
					output_tokens: 0,
					tool_calls: 0,
					started_at: null,
					finished_at: n,
					first_token_ms: null,
					first_tool_ms: null,
					handoff_candidate: null,
				},
				n,
			)
		}
		const grant = tenant.getHistoryStore("ws", "reader")!
		expect(grant.ids).toEqual(Array.from({ length: 50 }, (_, i) => "session_" + (50 - i)))
		expect(grant.more).toBe(true)
		let active = 0
		let peak = 0
		const result = await Effect.runPromise(
			searchMembers({ ...grant, workspace: "ws", actor: grant.store.actor }, "test", (id) =>
				Effect.gen(function* () {
					active++
					peak = Math.max(active, peak)
					yield* Effect.sleep("2 millis")
					active--
					if (id === "session_5") {
						return yield* Effect.fail("Unavailable")
					}
					return [1, 2].map((seq) => ({
						seq,
						turn: 1,
						author: "agent" as const,
						text: "test",
						truncated: false,
					}))
				}),
			),
		)
		expect(peak).toBe(8)
		expect(result.skipped).toEqual(["session_5"])
		expect(result.matches.map((match) => match.session_id)).toEqual(grant.ids.slice(0, 10))
		expect(tenant.getHistoryStore("different", "reader")).toBeNull()
		tenant.deleteUsageLedgerRowsByWorkspace("ws")
		expect(tenant.getHistoryStore("ws", "reader")).toBeNull()
	} finally {
		close()
	}
})
