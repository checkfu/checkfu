import type { BudgetMetric, BudgetWindowKind } from "@checkfu/sdk/Schemas"
import { byteSize } from "./artifact-view.ts"
import { editModelSpendLimit, parseModelSpendLimit, usd } from "./session-usage-format.ts"
import { countLabel, durationLabel } from "./usage-format.ts"

const MILLION = 1_000_000
const HOUR_MS = 3_600_000
const GB = 1024 ** 3

const storedSize = (bytes: number): string =>
	bytes < GB ? byteSize(bytes) : `${Number((bytes / GB).toFixed(3))} GB`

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
	storage_bytes: { label: "Stored data", unit: "GB", size: GB, show: storedSize },
}

export const BUDGET_WINDOWS: Record<BudgetWindowKind, string> = {
	daily: "a day",
	monthly: "a month",
	lifetime: "in total",
}

/** The typed limit in the metric's units, or undefined when it is not a limit the API takes. */
export const parseBudgetLimit = (text: string, metric: BudgetMetric): number | undefined => {
	const { size } = BUDGET_METRICS[metric]
	const whole = text.trim()
	const units =
		size === 1
			? /^\d+$/u.test(whole)
				? Number(whole)
				: 0
			: Math.round(((parseModelSpendLimit(text) ?? 0) * size) / MILLION)
	return Number.isSafeInteger(units) && units >= 1 ? units : undefined
}

export const editBudgetLimit = (units: number, metric: BudgetMetric): string => {
	const { size } = BUDGET_METRICS[metric]
	return size === 1 ? String(units) : editModelSpendLimit(Math.round((units / size) * MILLION))
}
