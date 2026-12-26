import { expect, it } from "vitest"
import { runBudgetUse, runCost } from "../src/session-usage-format.ts"

it("names a run's unpriced requests instead of showing it as free", () => {
	expect(runCost(0, 0)).toBe("$0.00")
	expect(runCost(1_250_000, 0)).toBe("$1.25")
	expect(runCost(0, 3)).toBe("3 unpriced")
	expect(runCost(1_250_000, 1)).toBe("$1.25 + 1 unpriced")
})

it("shows what a run's budget holds for requests of unknown cost", () => {
	const budget = { limit_micro_usd: 1_000_000, spent_micro_usd: 400_000 }
	expect(runBudgetUse({ ...budget, unpriced_requests: 0, unpriced_micro_usd: 0 })).toBe(
		"$0.40 of $1.00",
	)
	expect(runBudgetUse({ ...budget, unpriced_requests: 1, unpriced_micro_usd: 200_000 })).toBe(
		"$0.40 of $1.00, and up to $0.20 for 1 unpriced",
	)
	expect(runBudgetUse({ ...budget, unpriced_requests: 2, unpriced_micro_usd: null })).toBe(
		"$0.40 of $1.00, 2 unpriced",
	)
})
