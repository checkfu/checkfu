import * as Effect from "effect/Effect"
import type {
	EvalCase,
	EvalCaseResult,
	EvalGrade,
	EvalGrader,
	EvalRunComparison,
	EvalRunSummary,
	SessionRunResource,
} from "@checkfu/sdk/Api"
import type { UsageGroup } from "../Usage/UsageStore.ts"

/** Whether a case's run has stopped, so its reply can be graded. */
export const settled = (run: SessionRunResource): boolean =>
	run.status !== "queued" && run.status !== "running"

const unfinished = (run: SessionRunResource): string => {
	if (run.error !== null) {
		return `The run failed: ${run.error.message}`
	}
	return run.status === "requires_action"
		? "The run stopped to wait for an answer to a question, a tool confirmation or a custom tool result, and an eval run gives none. Put what the agent asks for in the case's input, or evaluate an agent version that does not wait."
		: `The run ended ${run.status}.`
}

type TextGrader = Exclude<EvalGrader, { readonly type: "rubric" | "code" | "json_schema" }>
/** A grader the reply's JSON is checked against. */
type JsonSchemaGrader = Extract<EvalGrader, { readonly type: "json_schema" }>
/** A grader a model answers. */
type RubricGrader = Extract<EvalGrader, { readonly type: "rubric" }>
/** A grader a script answers. */
type CodeGrader = Extract<EvalGrader, { readonly type: "code" }>

/** What the case gives a rubric or a script: its input, its expected text and the reply. */
export interface GradedReply {
	readonly input: string
	readonly expected: string | null
	readonly reply: string
}

/**
 * A model's or a script's verdict, or Later with why when it could not answer now and is asked again. The
 * reason is null when it was not asked because another pass asks it.
 */
export type Judged =
	| { readonly _tag: "Graded"; readonly grade: EvalGrade }
	| { readonly _tag: "Later"; readonly reason: string | null }

/** Who answers the graders that are not text checks. */
export interface EvalJudges {
	readonly rubric: (grader: RubricGrader, reply: GradedReply) => Effect.Effect<Judged>
	readonly code: (grader: CodeGrader, reply: GradedReply) => Effect.Effect<Judged>
	readonly json: (grader: JsonSchemaGrader, reply: GradedReply) => Effect.Effect<Judged>
}

const gradeText = (grader: TextGrader, evalCase: EvalCase, text: string): EvalGrade => {
	switch (grader.type) {
		case "exact_match":
		case "contains": {
			if (evalCase.expected === undefined) {
				return { type: grader.type, passed: false, reason: "The case has no expected text." }
			}
			const fold = (value: string) =>
				grader.case_sensitive === false ? value.trim().toLowerCase() : value.trim()
			const reply = fold(text)
			const expected = fold(evalCase.expected)
			if (grader.type === "exact_match") {
				return reply === expected
					? { type: grader.type, passed: true, reason: null }
					: { type: grader.type, passed: false, reason: "The reply is not the expected text." }
			}
			return reply.includes(expected)
				? { type: grader.type, passed: true, reason: null }
				: {
						type: grader.type,
						passed: false,
						reason: "The reply does not contain the expected text.",
					}
		}
	}
}

/**
 * Grades a settled run: a run that did not complete fails, and a completed one passes when every grader does.
 * Later when a model or a script could not answer now; the graders after it are not asked. `answered` holds
 * the grades an earlier try was given, and `keep` is told of each one a model or a script adds.
 */
export const gradeRun = (
	graders: ReadonlyArray<EvalGrader>,
	evalCase: EvalCase,
	run: SessionRunResource,
	judges: EvalJudges,
	answered: ReadonlyArray<EvalGrade>,
	keep: (answered: ReadonlyArray<EvalGrade>) => Effect.Effect<unknown>,
): Effect.Effect<
	| { readonly _tag: "Graded"; readonly grades: ReadonlyArray<EvalGrade> }
	| {
			readonly _tag: "Later"
			readonly grades: ReadonlyArray<EvalGrade>
			readonly reason: string | null
	  }
> => {
	if (run.status !== "completed") {
		return Effect.succeed({
			_tag: "Graded",
			grades: [{ type: "run", passed: false, reason: unfinished(run) }],
		})
	}
	const reply: GradedReply = {
		input: evalCase.input,
		expected: evalCase.expected ?? null,
		reply: run.text ?? "",
	}
	const judge = (grader: EvalGrader): Effect.Effect<Judged> => {
		switch (grader.type) {
			case "rubric":
				return judges.rubric(grader, reply)
			case "code":
				return judges.code(grader, reply)
			case "json_schema":
				return judges.json(grader, reply)
			default:
				return Effect.succeed({
					_tag: "Graded",
					grade: gradeText(grader, evalCase, reply.reply),
				})
		}
	}
	return Effect.gen(function* () {
		const grades = answered.slice()
		for (const grader of graders.slice(answered.length)) {
			const judged = yield* judge(grader)
			if (judged._tag === "Later") {
				return { _tag: "Later" as const, grades, reason: judged.reason }
			}
			grades.push(judged.grade)
			if (grades.length < graders.length && (grader.type === "rubric" || grader.type === "code")) {
				yield* keep(grades.slice())
			}
		}
		return { _tag: "Graded" as const, grades }
	})
}

/** Where one case of an eval run stands: its run and grades when it started, still to be sent, or why it could not. */
export type EvalCaseStart =
	| {
			readonly _tag: "Started"
			readonly run: SessionRunResource
			readonly grades: ReadonlyArray<EvalGrade> | null
	  }
	| { readonly _tag: "Unsent" }
	| { readonly _tag: "Refused"; readonly reason: string }

/** One case's result from where its run stands and what its session spent. */
export const caseResult = (input: {
	readonly evalCase: EvalCase
	readonly sessionId: EvalCaseResult["session_id"]
	readonly start: EvalCaseStart
	readonly costMicroUsd: number | null
	/** Why the case has no verdict yet, for one that waits. */
	readonly waitingReason?: string | undefined
}): EvalCaseResult => {
	const { evalCase, sessionId, start } = input
	const waiting = input.waitingReason === undefined ? {} : { waiting_reason: input.waitingReason }
	if (start._tag === "Refused") {
		return {
			case_id: evalCase.id,
			session_id: sessionId,
			run_status: null,
			passed: false,
			grades: [{ type: "run", passed: false, reason: start.reason }],
			text: null,
			latency_ms: null,
			usage: null,
			cost_micro_usd: input.costMicroUsd,
			unpriced_requests: 0,
		}
	}
	if (start._tag === "Unsent" || !settled(start.run)) {
		return {
			case_id: evalCase.id,
			session_id: sessionId,
			run_status: start._tag === "Unsent" ? "queued" : start.run.status,
			passed: null,
			...waiting,
			grades: [],
			text: null,
			latency_ms: null,
			usage: null,
			cost_micro_usd: input.costMicroUsd,
			unpriced_requests: 0,
		}
	}
	const { run, grades } = start
	return {
		case_id: evalCase.id,
		session_id: sessionId,
		run_status: run.status,
		// The reply is there before its grades when a grader has to wait.
		passed: grades === null ? null : grades.every((grade) => grade.passed),
		...(grades === null ? waiting : {}),
		grades: grades ?? [],
		text: run.text,
		latency_ms:
			run.started_at === null || run.completed_at === null
				? null
				: Math.max(0, run.completed_at.epochMilliseconds - run.started_at.epochMilliseconds),
		usage: run.usage,
		cost_micro_usd: input.costMicroUsd,
		unpriced_requests: 0,
	}
}

/** What a case's session spent on model requests, from what the usage ledger holds for that session. */
export const caseSpend = (
	recorded: Pick<UsageGroup, "cost_micro_usd" | "unpriced_requests"> | undefined,
	result: Pick<EvalCaseResult, "session_id" | "usage">,
): Pick<EvalCaseResult, "cost_micro_usd" | "unpriced_requests"> => {
	if (result.session_id === null) {
		return { cost_micro_usd: null, unpriced_requests: 0 }
	}
	if (recorded === undefined) {
		const { input_tokens = 0, output_tokens = 0 } = result.usage ?? {}
		// The run used a model and the ledger has no request of it, so the cost is unknown.
		return input_tokens + output_tokens > 0
			? { cost_micro_usd: null, unpriced_requests: 1 }
			: { cost_micro_usd: 0, unpriced_requests: 0 }
	}
	return {
		cost_micro_usd: recorded.cost_micro_usd,
		unpriced_requests: recorded.unpriced_requests,
	}
}

// Nearest-rank percentile of an ascending list.
const percentile = (sorted: ReadonlyArray<number>, p: number): number | null =>
	sorted.length === 0 ? null : (sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null)

/** The totals of an eval run's results. */
export const summarize = (results: ReadonlyArray<EvalCaseResult>): EvalRunSummary => {
	const done = results.filter((result) => result.passed !== null)
	const passed = done.filter((result) => result.passed === true).length
	const latencies = done
		.flatMap((result) => (result.latency_ms === null ? [] : [result.latency_ms]))
		.toSorted((a, b) => a - b)
	return {
		cases: results.length,
		settled: done.length,
		passed,
		failed: done.length - passed,
		pass_rate: done.length === 0 ? null : passed / done.length,
		input_tokens: results.reduce((sum, result) => sum + (result.usage?.input_tokens ?? 0), 0),
		output_tokens: results.reduce((sum, result) => sum + (result.usage?.output_tokens ?? 0), 0),
		cost_micro_usd: results.reduce((sum, result) => sum + (result.cost_micro_usd ?? 0), 0),
		unpriced_requests: results.reduce((sum, result) => sum + result.unpriced_requests, 0),
		p50_latency_ms: percentile(latencies, 0.5),
		p90_latency_ms: percentile(latencies, 0.9),
	}
}

const verdict = (results: ReadonlyArray<EvalCaseResult>, id: string) =>
	results.find((result) => result.case_id === id)?.passed ?? null

/** Each case's verdict in two runs of a set, and which run passed more of the cases both ran. */
export const compareResults = (
	base: {
		readonly status: "running" | "completed"
		readonly results: ReadonlyArray<EvalCaseResult>
	},
	other: {
		readonly status: "running" | "completed"
		readonly results: ReadonlyArray<EvalCaseResult>
	},
): Pick<EvalRunComparison, "better" | "cases"> => {
	const ids = [...new Set([...base.results, ...other.results].map((result) => result.case_id))]
	const cases = ids.map((id) => ({
		case_id: id,
		base_passed: verdict(base.results, id),
		other_passed: verdict(other.results, id),
	}))
	const shared = cases.filter((one) => one.base_passed !== null && one.other_passed !== null)
	const lead =
		shared.filter((one) => one.base_passed).length - shared.filter((one) => one.other_passed).length
	return {
		better:
			base.status === "running" || other.status === "running"
				? "undecided"
				: lead > 0
					? "base"
					: lead < 0
						? "other"
						: "tie",
		cases,
	}
}
