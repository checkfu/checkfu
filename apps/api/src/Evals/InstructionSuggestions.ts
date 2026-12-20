import type { EvalRunSummary } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"

/** The error types an instruction can help with; every other failure is the provider's, the budget's or the setup's. */
export const InstructionFixableError = Schema.Literals([
	"prompt_too_long",
	"empty_model_reply",
	"model_request_timeout",
])
/** An error type an instruction can help with. */
export type InstructionFixableError = typeof InstructionFixableError.Type

/** The sentence added to an agent's instructions for each error type an instruction can help with. */
export const INSTRUCTION_CHANGES = {
	prompt_too_long:
		"Keep the conversation short: read large files and tool results in parts, and summarize what you have read instead of quoting it back.",
	empty_model_reply:
		"End every turn with a written reply to the person, even when a tool did the work.",
	model_request_timeout:
		"Work in small steps, and reply as soon as you have the answer instead of exploring further.",
} as const satisfies { readonly [K in InstructionFixableError]: string }

const isFixable = Schema.is(InstructionFixableError)

/** The most open issues a suggestion reads. */
export const MAX_SUGGESTION_ISSUES = 50
/** The most of an eval set's newest runs searched for a suggestion's test. */
export const MAX_TEST_RUNS_READ = 50

/** An open failure issue, as a suggestion reads it. */
export interface OpenIssue {
	readonly id: string
	readonly error_type: string
}

/** An instruction change for one open issue: the sentence added, and the whole instructions it makes. */
export interface InstructionSuggestion {
	readonly issue_id: string
	readonly error_type: InstructionFixableError
	readonly change: string
	readonly system: string
}

/** One suggestion for each error type an instruction can help with, from the newest open issue of that type. */
export const suggestInstructionChanges = (
	issues: ReadonlyArray<OpenIssue>,
	currentSystem: string,
): ReadonlyArray<InstructionSuggestion> => {
	const seen = new Set<string>()
	return issues.flatMap((issue) => {
		const errorType = issue.error_type
		if (!isFixable(errorType) || seen.has(errorType)) {
			return []
		}
		seen.add(errorType)
		const change = INSTRUCTION_CHANGES[errorType]
		if (currentSystem.includes(change)) {
			return []
		}
		const system = currentSystem.trim() === "" ? change : `${currentSystem.trimEnd()}\n\n${change}`
		return [{ issue_id: issue.id, error_type: errorType, change, system }]
	})
}

/** An eval run of the set, as a ranking reads it. */
export interface TestRun {
	readonly id: string
	readonly agent_version: number
	readonly system: string | null
	readonly summary: EvalRunSummary | null
}

/** How a suggestion's run did against the run with the current instructions. */
export type TestVerdict = "suggestion" | "current" | "tie" | "undecided"

const verdictOf = (suggested: TestRun, baseline: TestRun | undefined): TestVerdict => {
	if (suggested.summary === null || baseline === undefined || baseline.summary === null) {
		return "undecided"
	}
	const delta = suggested.summary.passed - baseline.summary.passed
	return delta > 0 ? "suggestion" : delta < 0 ? "current" : "tie"
}

/**
 * Finds, among runs newest first, the newest run of the agent's current version with its own instructions, and the
 * newest with each suggestion's, then puts the suggestions that passed the most cases first and untested ones last.
 */
export const rankSuggestions = (
	suggestions: ReadonlyArray<InstructionSuggestion>,
	runs: ReadonlyArray<TestRun>,
	version: number,
) => {
	const current = runs.filter((run) => run.agent_version === version)
	const baseline = current.find((run) => run.system === null)
	const tested = suggestions.map((suggestion) => {
		const run = current.find((candidate) => candidate.system === suggestion.system)
		return {
			...suggestion,
			test: run === undefined ? null : { run, better: verdictOf(run, baseline) },
		}
	})
	const score = (entry: (typeof tested)[number]) => entry.test?.run.summary?.pass_rate ?? -1
	return { baseline, suggestions: tested.toSorted((a, b) => score(b) - score(a)) }
}
