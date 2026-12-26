import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"

const microsPerDollar = 1_000_000

export const parseModelSpendLimit = (text: string): number | null | undefined => {
	const trimmed = text.trim()
	if (trimmed === "") {
		return null
	}
	if (!/^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/u.test(trimmed)) {
		return undefined
	}
	const [dollars = "", fraction = ""] = trimmed.split(".")
	const micros = Number(dollars) * microsPerDollar + Number(fraction.padEnd(6, "0"))
	return Number.isSafeInteger(micros) && micros <= MAX_QUERY_INTEGER ? micros : undefined
}

export const editModelSpendLimit = (micros: number | undefined) =>
	micros === undefined ? "" : (micros / microsPerDollar).toFixed(6).replace(/\.?0+$/u, "")

export const dollars = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 6,
})
export const usd = (micro: number) => dollars.format(micro / microsPerDollar)

/** A run's cost, which leaves out its requests with no known price, so those are named beside it. */
export const runCost = (micro: number, unpriced: number) =>
	unpriced === 0
		? usd(micro)
		: micro === 0
			? `${unpriced} unpriced`
			: `${usd(micro)} + ${unpriced} unpriced`

/** What counts toward a run's budget: known spend, and the most its requests of unknown cost were expected to cost. */
export const runBudgetUse = (budget: {
	readonly limit_micro_usd: number
	readonly spent_micro_usd: number
	readonly unpriced_requests: number
	readonly unpriced_micro_usd?: number | null
}) => {
	const known = `${usd(budget.spent_micro_usd)} of ${usd(budget.limit_micro_usd)}`
	const most = budget.unpriced_micro_usd ?? null
	return budget.unpriced_requests === 0
		? known
		: most === null
			? `${known}, ${budget.unpriced_requests} unpriced`
			: `${known}, and up to ${usd(most)} for ${budget.unpriced_requests} unpriced`
}

export const seconds = (ms: number | null) => (ms === null ? "—" : `${(ms / 1000).toFixed(1)} s`)

export const providerReceiptScope = "Provider requests made outside Checkfu are excluded."
