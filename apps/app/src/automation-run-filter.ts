import { AutomationRunOutcome, automationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import { Schema } from "effect"

export const RunHistoryFilter = Schema.Literals([
	"all",
	...AutomationRunOutcome.literals,
	"started",
	"succeeded",
])
export type RunHistoryStatus = typeof RunHistoryFilter.Type
const isRunHistoryFilter = Schema.is(RunHistoryFilter)
export const readRunHistoryFilter = (raw: string | undefined): RunHistoryStatus =>
	isRunHistoryFilter(raw) ? raw : "all"

const isSavedStatus = (filter: RunHistoryStatus) => filter === "started" || filter === "succeeded"

export const runHistoryFilterQuery = (filter: RunHistoryStatus) =>
	filter === "all" ? {} : isSavedStatus(filter) ? { status: filter } : { outcome: filter }

export const matchesRunHistory = (
	filter: RunHistoryStatus,
	run: Parameters<typeof automationRunOutcome>[0],
) => filter === "all" || (isSavedStatus(filter) ? run.status : automationRunOutcome(run)) === filter

export const runHistoryFilterLabel = (filter: Exclude<RunHistoryStatus, "all">): string => {
	switch (filter) {
		case "session_opened":
			return "Session opened"
		case "started":
			return "Session runs"
		case "succeeded":
			return "Completed workflows"
		default:
			return filter.charAt(0).toUpperCase() + filter.slice(1)
	}
}
