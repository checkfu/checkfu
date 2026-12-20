import { describe, expect, it } from "vitest"
import {
	INSTRUCTION_CHANGES,
	rankSuggestions,
	suggestInstructionChanges,
} from "../src/Evals/InstructionSuggestions.ts"

const summary = (passed: number) => ({
	cases: 4,
	settled: 4,
	passed,
	failed: 4 - passed,
	pass_rate: passed / 4,
	input_tokens: 0,
	output_tokens: 0,
	cost_micro_usd: 0,
	unpriced_requests: 0,
	p50_latency_ms: null,
	p90_latency_ms: null,
})

describe("instruction suggestions", () => {
	it("suggests one change per error type an instruction can help with, and none the instructions already hold", () => {
		const issues = [
			{ id: "iss_1", error_type: "model_request_timeout" },
			{ id: "iss_2", error_type: "model_request_timeout" },
			{ id: "iss_3", error_type: "model_overloaded_error" },
			{ id: "iss_4", error_type: "prompt_too_long" },
		]
		expect(suggestInstructionChanges(issues, "")).toEqual([
			{
				issue_id: "iss_1",
				error_type: "model_request_timeout",
				change: INSTRUCTION_CHANGES.model_request_timeout,
				system: INSTRUCTION_CHANGES.model_request_timeout,
			},
			{
				issue_id: "iss_4",
				error_type: "prompt_too_long",
				change: INSTRUCTION_CHANGES.prompt_too_long,
				system: INSTRUCTION_CHANGES.prompt_too_long,
			},
		])
		expect(
			suggestInstructionChanges(issues, `Be kind.\n\n${INSTRUCTION_CHANGES.prompt_too_long}`).map(
				({ error_type, system }) => [error_type, system],
			),
		).toEqual([
			[
				"model_request_timeout",
				`Be kind.\n\n${INSTRUCTION_CHANGES.prompt_too_long}\n\n${INSTRUCTION_CHANGES.model_request_timeout}`,
			],
		])
	})

	it("ranks tested changes by pass rate against the current version's own run, and leaves untested ones last", () => {
		const [timeout, tooLong] = suggestInstructionChanges(
			[
				{ id: "iss_1", error_type: "model_request_timeout" },
				{ id: "iss_2", error_type: "prompt_too_long" },
				{ id: "iss_3", error_type: "empty_model_reply" },
			],
			"",
		)
		const runs = [
			{ id: "evrun_old_version", agent_version: 1, system: null, summary: summary(4) },
			{
				id: "evrun_too_long",
				agent_version: 2,
				system: tooLong?.system ?? "",
				summary: summary(3),
			},
			{ id: "evrun_timeout", agent_version: 2, system: timeout?.system ?? "", summary: summary(1) },
			{ id: "evrun_baseline", agent_version: 2, system: null, summary: summary(2) },
		]
		const ranked = rankSuggestions(
			suggestInstructionChanges(
				[
					{ id: "iss_1", error_type: "model_request_timeout" },
					{ id: "iss_2", error_type: "prompt_too_long" },
					{ id: "iss_3", error_type: "empty_model_reply" },
				],
				"",
			),
			runs,
			2,
		)
		expect(ranked.baseline?.id).toBe("evrun_baseline")
		expect(
			ranked.suggestions.map(({ error_type, test }) => [
				error_type,
				test?.run.id ?? null,
				test?.better ?? null,
			]),
		).toEqual([
			["prompt_too_long", "evrun_too_long", "suggestion"],
			["model_request_timeout", "evrun_timeout", "current"],
			["empty_model_reply", null, null],
		])
	})
})
