import { describe, expect, it } from "vitest"
import { dropProbability, dropped } from "./Fisher.ts"

describe("Fisher's exact test for a drop in pass rate", () => {
	it("matches the one-sided p-value of a textbook table", () => {
		expect(dropProbability({ passed: 10, runs: 10 }, { passed: 5, runs: 10 })).toBeCloseTo(
			252 / 15_504,
			10,
		)
		expect(dropProbability({ passed: 8, runs: 10 }, { passed: 6, runs: 10 })).toBeCloseTo(
			12_180 / 38_760,
			10,
		)
	})

	it("flags a real drop and nothing else", () => {
		expect(dropped({ passed: 30, runs: 30 }, { passed: 12, runs: 30 })).toBe(true)
		expect(dropped({ passed: 9, runs: 10 }, { passed: 8, runs: 10 })).toBe(false)
		expect(dropped({ passed: 5, runs: 10 }, { passed: 10, runs: 10 })).toBe(false)
		expect(dropped({ passed: 0, runs: 0 }, { passed: 0, runs: 0 })).toBe(false)
	})
})
