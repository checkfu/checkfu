import type {
	AutomationCriteria,
	AutomationQuestion,
	AutomationRunStep,
} from "@checkfu/sdk/Schemas"
import type { JudgmentBatchAnswer } from "./Judgment.external.ts"
import { DEFAULT_YES_NO_SURE_AT } from "./Graph.ts"

export const criteriaQuestions = (
	criteria: AutomationCriteria,
): Readonly<Record<string, AutomationQuestion>> =>
	Object.fromEntries(criteria.checks.map(({ name, ask }) => [name, { type: "yes_no", ask }]))

type Attempt = NonNullable<AutomationRunStep["criteria"]>[number]

export const criteriaAttempt = (
	criteria: AutomationCriteria,
	attempt: number,
	answer: JudgmentBatchAnswer,
) => {
	const sure = criteria.sure_at ?? DEFAULT_YES_NO_SURE_AT
	const checks: Array<readonly [string, Attempt["checks"][string]]> = []
	const revise: Array<string> = []
	for (const check of criteria.checks) {
		const probability = answer.probabilities[check.name]?.[0]
		if (
			probability === undefined ||
			!Number.isFinite(probability) ||
			probability < 0 ||
			probability > 1
		) {
			return null
		}
		const verdict = probability >= sure ? "yes" : probability <= 1 - sure ? "no" : "unsure"
		checks.push([check.name, { answer: verdict, probability }])
		if (verdict === "no" || (verdict === "unsure" && criteria.on_unsure !== "accept")) {
			revise.push(`- ${check.name}: ${check.ask.slice(0, 512)}`)
		}
	}
	const trace: Attempt = {
		attempt,
		checks: Object.fromEntries(checks),
		...(answer.input_tokens === undefined ? {} : { input_tokens: answer.input_tokens }),
	}
	return { trace, revise }
}
