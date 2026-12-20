import { describe, expect, it } from "vitest"
import { comparisonHeadline, runLabels } from "../src/pages/Evals.ts"

const side = (run: string, version: number, passed: number, cost: number) => ({
	eval_run_id: run,
	system: null,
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
	const row = { agent_id: "agent_1", agent_version: 1, system: null }
	const label = runLabels(
		[
			{ ...row, id: "evrun_a" },
			{ ...row, id: "evrun_b", agent_version: 2 },
			{ ...row, id: "evrun_c", agent_version: 3 },
		],
		{ agent_1: "Adder" },
	)
	it("distinguishes repeated runs and agents with the same display name", () => {
		const repeated = runLabels(
			[
				{ ...row, id: "evrun_a" },
				{ ...row, id: "evrun_b" },
				{ ...row, id: "evrun_c", agent_id: "agent_2" },
			],
			{ agent_1: "Adder", agent_2: "Adder" },
		)
		expect(repeated("evrun_a")).toBe("Adder v1 · evrun_a")
		expect(repeated("evrun_b")).toBe("Adder v1 · evrun_b")
		expect(repeated("evrun_c")).toBe("Adder v1 · evrun_c")
	})
	it("names the version that passed more and what each cost, or says why neither did", () => {
		const base = side("evrun_a", 1, 10, 200_000)
		const unpriced = side("evrun_c", 3, 20, 0)
		unpriced.summary.unpriced_requests = 1
		expect(
			comparisonHeadline({ base, other: unpriced, better: "other", cases: [] }, label),
		).toContain("Adder v3 cost 1 unpriced")
		const other = side("evrun_b", 2, 20, 400_000)
		expect(comparisonHeadline({ base, other, better: "other", cases: [] }, label)).toBe(
			"Adder v2 did better: it passed 20 of 20 cases, against 10. Adder v1 cost $0.20. Adder v2 cost $0.40.",
		)
		expect(comparisonHeadline({ base: other, other: base, better: "base", cases: [] }, label)).toBe(
			"Adder v2 did better: it passed 20 of 20 cases, against 10. Adder v2 cost $0.40. Adder v1 cost $0.20.",
		)
		expect(comparisonHeadline({ base, other: base, better: "tie", cases: [] }, label)).toBe(
			"Both passed 10 of 20 cases. Adder v1 cost $0.20. Adder v1 cost $0.20.",
		)
		expect(comparisonHeadline({ base, other, better: "undecided", cases: [] }, label)).toMatch(
			/^A run is still going, so neither has done better yet\./u,
		)
	})
})
