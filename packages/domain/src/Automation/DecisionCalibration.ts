import type { AutomationQuestion } from "@checkfu/sdk/Schemas"
import { decideExit, DEFAULT_CHOICE_SURE_AT, DEFAULT_YES_NO_SURE_AT } from "./Graph.ts"

interface Example {
	readonly expected_exit: string
	readonly probabilities: ReadonlyArray<number>
}

export const runProbabilities = (
	question: AutomationQuestion,
	probabilities: Readonly<Record<string, number>>,
): ReadonlyArray<number> | null => {
	const names =
		question.type === "yes_no"
			? ["yes"]
			: question.type === "choose"
				? Object.keys(question.options)
				: question.levels.map((_, index) => String(index))
	const values: Array<number> = []
	for (const name of names) {
		const probability = probabilities[name]
		if (probability === undefined) {
			return null
		}
		values.push(probability)
	}
	return values
}

export const calibrateDecision = (
	question: AutomationQuestion,
	examples: ReadonlyArray<Example>,
) => {
	const configured =
		question.sure_at ??
		(question.type === "choose" ? DEFAULT_CHOICE_SURE_AT : DEFAULT_YES_NO_SURE_AT)
	const thresholds = [...new Set([0.5, 0.6, 0.67, 0.7, 0.8, 0.9, 0.95, configured])].toSorted(
		(left, right) => left - right,
	)
	const candidates = thresholds.map((sure_at) => {
		let accepted = 0
		let correct = 0
		for (const example of examples) {
			const prediction = decideExit({ ...question, sure_at }, example.probabilities)
			if (prediction !== "unsure") {
				accepted += 1
				correct += Number(prediction === example.expected_exit)
			}
		}
		return {
			sure_at,
			accepted,
			correct,
			accuracy: accepted === 0 ? null : correct / accepted,
			abstention: examples.length === 0 ? null : 1 - accepted / examples.length,
		}
	})
	const best = candidates
		.filter(({ accepted }) => accepted > 0)
		.sort(
			(a, b) =>
				2 * b.correct - b.accepted - (2 * a.correct - a.accepted) ||
				a.accepted - a.correct - (b.accepted - b.correct) ||
				Math.abs(configured - a.sure_at) - Math.abs(configured - b.sure_at),
		)[0]
	return { samples: examples.length, candidates, suggested_sure_at: best?.sure_at ?? null }
}
