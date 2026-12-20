import { describe, expect, it } from "vitest"
import { suggestEvalCases } from "../src/Evals/EvalSuggestions.ts"
import type { ReadRun } from "../src/Evals/EvalSuggestions.ts"

const run = (turn: number, input: string, reply: string | null = null): ReadRun => ({
	session_id: "sesn_1",
	turn,
	error_type: reply === null ? "model_overloaded_error" : null,
	exchange: { input, reply },
})

describe("suggestEvalCases", () => {
	it("gives failures at most half the cases while common shapes can fill the rest, and all of them when none can", () => {
		const failed = Array.from({ length: 8 }, (_, i) => run(100 - i, `failure number ${i}`))
		const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"]
		const completed = words.map((word, i) => run(50 - i, `${word} question`, "ok"))
		const mixed = suggestEvalCases(failed, completed)
		expect(mixed.map(({ source }) => source.type)).toEqual([
			...Array.from({ length: 5 }, () => "failed"),
			...Array.from({ length: 5 }, () => "common"),
		])
		expect(mixed.map(({ id }) => id).slice(4, 6)).toEqual(["failed-5", "common-6"])

		const fewShapes = suggestEvalCases(failed, completed.slice(0, 1))
		expect(fewShapes.map(({ source }) => source.type)).toEqual([
			...Array.from({ length: 8 }, () => "failed"),
			"common",
		])
	})

	it("skips runs with no message, a common run with no reply, and a message already suggested", () => {
		const cases = suggestEvalCases(
			[run(9, "same"), run(8, "same"), { ...run(7, ""), exchange: { input: null, reply: null } }],
			[run(6, "same", "ok"), run(5, "fresh", null), run(4, "other one", "fine")],
		)
		expect(cases.map(({ input, expected }) => [input, expected])).toEqual([
			["same", null],
			["other one", "fine"],
		])
	})
})
