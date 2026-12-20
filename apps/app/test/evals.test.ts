import { describe, expect, it } from "vitest"
import { comparisonHeadline } from "../src/pages/Evals.ts"

const side = (run: string, version: number, passed: number, cost: number) => ({
	eval_run_id: run,
	agent_version: version,
	summary: {
		cases: 20,
		settled: 20,
		passed,
		failed: 20 - passed,
		pass_rate: passed / 20,
		input_tokens: 0,
		output_tokens: 0,
		cost_micro_usd: cost,
		unpriced_requests: 0,
		p50_latency_ms: null,
		p90_latency_ms: null,
	},
})

describe("comparisonHeadline", () => {
	it("names the version that passed more and what each cost, or says why neither did", () => {
		const base = side("evrun_a", 1, 10, 200_000)
		const unpriced = side("evrun_c", 3, 20, 0)
		unpriced.summary.unpriced_requests = 1
		expect(comparisonHeadline({ base, other: unpriced, better: "other", cases: [] })).toContain(
			"agent version 3 cost 1 unpriced",
		)
		const other = side("evrun_b", 2, 20, 400_000)
		expect(comparisonHeadline({ base, other, better: "other", cases: [] })).toBe(
			"Agent version 2 did better: it passed 20 of 20 cases, against 10. Agent version 1 cost $0.20; agent version 2 cost $0.40.",
		)
		expect(comparisonHeadline({ base: other, other: base, better: "base", cases: [] })).toBe(
			"Agent version 2 did better: it passed 20 of 20 cases, against 10. Agent version 2 cost $0.40; agent version 1 cost $0.20.",
		)
		expect(comparisonHeadline({ base, other: base, better: "tie", cases: [] })).toBe(
			"Both passed 10 of 20 cases. Agent version 1 cost $0.20; agent version 1 cost $0.20.",
		)
		expect(comparisonHeadline({ base, other, better: "undecided", cases: [] })).toMatch(
			/^A run is still going, so neither has done better yet\./u,
		)
	})
})
