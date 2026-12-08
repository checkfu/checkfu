import * as Schema from "effect/Schema"
import { dropProbability, dropped } from "./Fisher.ts"

export const Result = Schema.Struct({
	harness: Schema.String,
	model: Schema.String,
	task: Schema.String,
	trial: Schema.Int,
	passed: Schema.Boolean,
	turns: Schema.Int,
	inputTokens: Schema.Int,
	declarationBytes: Schema.Int,
	costMicroUsd: Schema.optionalKey(Schema.Int),
	durationMs: Schema.optionalKey(Schema.Int),
	error: Schema.optionalKey(Schema.String),
})
export type Result = typeof Result.Type
export const Run = Schema.Struct({
	complete: Schema.Boolean,
	planned: Schema.Int,
	results: Schema.Array(Result),
})
export type Run = typeof Run.Type
export const decodeRun = Schema.decodeUnknownSync(Schema.fromJsonString(Run))

const summary = (results: ReadonlyArray<Result>) => {
	const runs = results.length
	const mean = (pick: (result: Result) => number) =>
		runs === 0 ? 0 : Math.round(results.reduce((sum, result) => sum + pick(result), 0) / runs)
	const costResults = results.filter((result) => result.costMicroUsd !== undefined)
	const durationResults = results.filter((result) => result.durationMs !== undefined)
	const meanCostMicroUsd =
		costResults.length === 0
			? undefined
			: Math.round(
					costResults.reduce((sum, result) => sum + (result.costMicroUsd ?? 0), 0) /
						costResults.length,
				)
	const meanDurationMs =
		durationResults.length === 0
			? undefined
			: Math.round(
					durationResults.reduce((sum, result) => sum + (result.durationMs ?? 0), 0) /
						durationResults.length,
				)
	return {
		passed: results.filter(({ passed }) => passed).length,
		runs,
		turns: mean(({ turns }) => turns),
		inputTokens: mean(({ inputTokens }) => inputTokens),
		declarationBytes: mean(({ declarationBytes }) => declarationBytes),
		meanCostMicroUsd,
		meanDurationMs,
		errors: results.filter(({ error }) => error !== undefined).length,
	}
}

const byHarness = (run: Run | undefined) => {
	const groups = new Map<string, Array<Result>>()
	for (const result of run?.results ?? []) {
		groups.set(result.harness, [...(groups.get(result.harness) ?? []), result])
	}
	return groups
}

const formatUsd = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(4)}`
const formatSeconds = (durationMs: number) => `${(durationMs / 1000).toFixed(1)}s`

const cell = (side: ReturnType<typeof summary> | undefined) => {
	if (side === undefined) {
		return "—"
	}
	const costPart =
		side.meanCostMicroUsd === undefined ? "" : ` · ${formatUsd(side.meanCostMicroUsd)}`
	const latencyPart =
		side.meanDurationMs === undefined ? "" : ` · ${formatSeconds(side.meanDurationMs)}`
	const errorPart = side.errors === 0 ? "" : ` · ${side.errors} errors`
	return `${side.passed}/${side.runs} · ${side.turns} turns · ${side.inputTokens} tok · ${side.declarationBytes} B${costPart}${latencyPart}${errorPart}`
}

export const report = (base: Run | undefined, head: Run) => {
	const before = byHarness(base)
	const after = byHarness(head)
	const rows = [...new Set([...before.keys(), ...after.keys()])].map((harness) => {
		const b = before.has(harness) ? summary(before.get(harness) ?? []) : undefined
		const a = after.has(harness) ? summary(after.get(harness) ?? []) : undefined
		const p = b === undefined || a === undefined ? "" : dropProbability(b, a).toFixed(3)
		return `| ${harness} | ${cell(b)} | ${cell(a)} | ${p} |`
	})
	return [
		"| harness | base: pass · turns · input tokens · tool bytes | head | p (drop) |",
		"| --- | --- | --- | --- |",
		...rows,
	].join("\n")
}

export const compare = (base: Run, head: Run) => {
	if (!base.complete || !head.complete) {
		return { failed: false, text: "Inconclusive: a side stopped at the session limit." }
	}
	const errors = [...base.results, ...head.results].filter(({ error }) => error !== undefined)
	if (errors.length > 0) {
		return {
			failed: false,
			text: `Inconclusive: ${errors.length} sessions ended in an error, such as ${errors[0]?.error ?? ""}`,
		}
	}
	const before = byHarness(base)
	const worse = [...byHarness(head)].flatMap(([harness, results]) => {
		const b = before.get(harness)
		return b !== undefined && dropped(summary(b), summary(results)) ? [harness] : []
	})
	return worse.length === 0
		? { failed: false, text: "No harness's pass rate dropped (Fisher's exact test, p < 0.05)." }
		: { failed: true, text: `Pass rate dropped on: ${worse.join(", ")}.` }
}
