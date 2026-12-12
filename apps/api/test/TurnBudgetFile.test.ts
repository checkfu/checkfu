import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

interface TurnBudgetScenario {
	readonly totalRpcCalls: number
	readonly rpcByEdge: Readonly<Record<string, number>>
}

interface TurnBudgetFile {
	readonly schema_version: number
	readonly scenarios: Readonly<Record<string, TurnBudgetScenario>>
}

describe("turn-budget.json invariants", () => {
	it("matches totalRpcCalls to the exact sum of rpcByEdge counts for every scenario", () => {
		const raw = readFileSync(join(import.meta.dirname, "workerd/turn-budget.json"), "utf8")
		const budget = JSON.parse(raw) as TurnBudgetFile
		for (const [name, scenario] of Object.entries(budget.scenarios)) {
			const edgeSum = Object.values(scenario.rpcByEdge).reduce((acc, count) => acc + count, 0)
			expect(
				edgeSum,
				`${name}: sum(rpcByEdge) (${edgeSum}) must equal totalRpcCalls (${scenario.totalRpcCalls})`,
			).toBe(scenario.totalRpcCalls)
		}
	})
})
