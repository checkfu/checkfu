import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { Schema } from "effect"
import { hrefWith } from "./effect-ui/Navigation.ts"

export const RunHistoryFilter = Schema.Literals(["all", "started", "failed"])
type RunHistoryStatus = typeof RunHistoryFilter.Type
const isRunHistoryFilter = Schema.is(RunHistoryFilter)
export const readRunHistoryFilter = (raw: string | undefined): RunHistoryStatus =>
	isRunHistoryFilter(raw) ? raw : "all"

const historySearch = (filter: RunHistoryStatus, page?: string) => ({
	runs: filter === "all" ? undefined : filter,
	page,
})

export const automationPath = (id: string, filter: RunHistoryStatus = "all", page?: string) =>
	hrefWith(`/automations/${encodeURIComponent(id)}`, historySearch(filter, page))

export const automationRunHistoryAnchor = (run: number) => `run-history-${run}`

export const automationRunPath = (
	id: string,
	run: number,
	filter: RunHistoryStatus = "all",
	page?: string,
) => hrefWith(`${automationPath(id)}/runs/${run}`, historySearch(filter, page))

export const automationRunSessionPath = (
	session: string,
	automation: string,
	run: number,
	filter: RunHistoryStatus = "all",
	page?: string,
) =>
	hrefWith(`/sessions/${encodeURIComponent(session)}`, {
		from: automationRunPath(automation, run, filter, page),
	})

export const readAutomationRunNumber = (raw: string): number | undefined => {
	const run = Number(raw)
	return /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(run) && run <= MAX_QUERY_INTEGER
		? run
		: undefined
}
