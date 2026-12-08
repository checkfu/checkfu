import { describe, expect, it } from "vitest"
import { compare, report } from "./Report.ts"
import type { Result, Run } from "./Report.ts"
import { tasks } from "./Tasks.ts"

const run = (passes: number, runs = 30, complete = true): Run => ({
	complete,
	planned: runs,
	results: Array.from({ length: runs }, (_, trial): Result => ({
		harness: "pi",
		model: "m",
		task: "one/small",
		trial,
		passed: trial < passes,
		turns: 2,
		inputTokens: 1000,
		declarationBytes: 500,
	})),
})

describe("scorecard comparison", () => {
	it("passes two equal runs and fails a real drop", () => {
		expect(compare(run(28), run(27)).failed).toBe(false)
		expect(compare(run(28), run(10))).toEqual({ failed: true, text: "Pass rate dropped on: pi." })
	})

	it("calls a truncated run inconclusive instead of failing it", () => {
		expect(compare(run(28), run(0, 30, false))).toMatchObject({ failed: false })
	})

	it("calls a run with session errors inconclusive", () => {
		const failing = run(0)
		const errored = {
			...failing,
			results: failing.results.map((result) => ({ ...result, error: "401" })),
		}
		expect(compare(run(28), errored)).toMatchObject({ failed: false })
	})

	it("prints one row per harness", () => {
		expect(report(run(28), run(27)).split("\n")).toHaveLength(3)
	})

	it("formats mean cost per task and latency per task when present", () => {
		const metered: Run = {
			complete: true,
			planned: 2,
			results: [
				{
					harness: "claude-code",
					model: "claude-sonnet-4-6",
					task: "one/small",
					trial: 0,
					passed: true,
					turns: 2,
					inputTokens: 1200,
					declarationBytes: 400,
					costMicroUsd: 12_500,
					durationMs: 2400,
				},
				{
					harness: "claude-code",
					model: "claude-sonnet-4-6",
					task: "one/small",
					trial: 1,
					passed: true,
					turns: 2,
					inputTokens: 1400,
					declarationBytes: 400,
					costMicroUsd: 17_500,
					durationMs: 3600,
				},
			],
		}
		const table = report(undefined, metered)
		expect(table).toContain("$0.0150")
		expect(table).toContain("3.0s")
	})
})

describe("scorecard tasks", () => {
	it("has twelve tasks across both fixtures, each checked by what the server received", () => {
		expect(tasks).toHaveLength(12)
		const flight = tasks.find(({ name }) => name === "impossible/small")
		expect(flight?.verify([], "I can't book flights.")).toBe(true)
		expect(flight?.verify([{ name: "lookup_weather", arguments: {} }], "I can't.")).toBe(false)
		const chain = tasks.find(({ name }) => name === "chain/large")
		expect(
			chain?.verify(
				[
					{ name: "find_contact", arguments: { name: "Dana Reyes" } },
					{
						name: "create_ticket",
						arguments: { title: "dana.reyes@example.com", priority: "high" },
					},
				],
				"",
			),
		).toBe(true)
	})
})
