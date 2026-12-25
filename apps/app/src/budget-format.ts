import type { BudgetMetric, BudgetWindowKind } from "@checkfu/sdk/Schemas"
import { byteSize } from "./artifact-view.ts"
import { editModelSpendLimit, parseModelSpendLimit, usd } from "./session-usage-format.ts"
import { countLabel, durationLabel } from "./usage-format.ts"

const MILLION = 1_000_000
const HOUR_MS = 3_600_000

/** What each metric counts, the unit a person types its limit in, and how many metric units that is. */
export const BUDGET_METRICS: Record<
	BudgetMetric,
	{
		readonly label: string
		readonly unit: string
		readonly size: number
		readonly show: (units: number) => string
	}
> = {
	total_spend_micro_usd: { label: "Model spend", unit: "US dollars", size: MILLION, show: usd },
	total_tokens: { label: "Tokens", unit: "tokens", size: 1, show: countLabel },
	machine_ms: { label: "Machine time", unit: "hours", size: HOUR_MS, show: durationLabel },
	agent_ms: { label: "Agent time", unit: "hours", size: HOUR_MS, show: durationLabel },
	storage_bytes: { label: "Stored data", unit: "GB", size: 1024 ** 3, show: byteSize },
}

export const BUDGET_WINDOWS: Record<BudgetWindowKind, string> = {
	daily: "a day",
	monthly: "a month",
	lifetime: "in total",
}

/** The typed limit in the metric's units, or undefined when it is not a limit the API takes. */
export const parseBudgetLimit = (text: string, metric: BudgetMetric): number | undefined => {
	const millionths = parseModelSpendLimit(text)
	if (millionths === null || millionths === undefined) {
		return undefined
	}
	const { size } = BUDGET_METRICS[metric]
	const units = size === 1 ? millionths / MILLION : Math.round((millionths * size) / MILLION)
	return Number.isSafeInteger(units) && units >= 1 ? units : undefined
}

export const editBudgetLimit = (units: number, metric: BudgetMetric): string =>
	editModelSpendLimit(Math.round((units / BUDGET_METRICS[metric].size) * MILLION))
