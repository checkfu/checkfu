import { AutomationRunStatus } from "@checkfu/sdk/AutomationRuns"
import { Schema } from "effect"

export const RunHistoryFilter = Schema.Literals(["all", ...AutomationRunStatus.literals])
export type RunHistoryStatus = typeof RunHistoryFilter.Type
const isRunHistoryFilter = Schema.is(RunHistoryFilter)
export const readRunHistoryFilter = (raw: string | undefined): RunHistoryStatus =>
	isRunHistoryFilter(raw) ? raw : "all"
