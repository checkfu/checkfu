const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

/** A duration as its two largest units, such as "2 h 5 min", "3 min 4 s", "12 s" or "350 ms". */
export const durationLabel = (ms: number): string => {
	if (ms < SECOND) {
		return `${Math.round(ms)} ms`
	}
	if (ms < MINUTE) {
		return `${Math.floor(ms / SECOND)} s`
	}
	if (ms < HOUR) {
		const seconds = Math.floor((ms % MINUTE) / SECOND)
		return `${Math.floor(ms / MINUTE)} min${seconds === 0 ? "" : ` ${seconds} s`}`
	}
	const minutes = Math.floor((ms % HOUR) / MINUTE)
	return `${Math.floor(ms / HOUR)} h${minutes === 0 ? "" : ` ${minutes} min`}`
}

const counts = new Intl.NumberFormat("en-US")

/** A count with digit grouping, such as "12,345". */
export const countLabel = (count: number): string => counts.format(count)

/** The windows the usage page reads, in whole UTC days back from today. */
export const USAGE_WINDOWS = [7, 30] as const
export type UsageWindow = (typeof USAGE_WINDOWS)[number]

/** The window a `days` search value names, 7 days when it names none. */
export const usageWindowOf = (days: string | undefined): UsageWindow =>
	USAGE_WINDOWS.find((window) => String(window) === days) ?? 7

/** The start of the window: midnight UTC, `days - 1` days before the day of `nowMs`. */
export const usageWindowStart = (days: UsageWindow, nowMs: number): Date => {
	const today = Math.floor(nowMs / (24 * HOUR)) * 24 * HOUR
	return new Date(today - (days - 1) * 24 * HOUR)
}
