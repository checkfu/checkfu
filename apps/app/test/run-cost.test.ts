import { expect, it } from "vitest"
import { runCost } from "../src/session-usage-format.ts"

it("names a run's unpriced requests instead of showing it as free", () => {
	expect(runCost(0, 0)).toBe("$0.00")
	expect(runCost(1_250_000, 0)).toBe("$1.25")
	expect(runCost(0, 3)).toBe("3 unpriced")
	expect(runCost(1_250_000, 1)).toBe("$1.25 + 1 unpriced")
})
