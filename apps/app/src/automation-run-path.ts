import type { RunHistoryStatus } from "./automation-run-filter.ts"
import { readAutomationRunNumber } from "./automation-run-number.ts"
import { hrefWith } from "./effect-ui/Navigation.ts"

const historySearch = (filter: RunHistoryStatus, page?: string) => ({
	runs: filter === "all" ? undefined : filter,
	page,
})

export const automationPath = (id: string, filter: RunHistoryStatus = "all", page?: string) =>
	hrefWith(`/automations/${encodeURIComponent(id)}`, historySearch(filter, page))

export const automationRunHistoryAnchor = (run: number) => `run-history-${run}`

export const automationRunStepAnchor = (index: number) => `run-step-${index + 1}`

export const automationRunPath = (
	id: string,
	run: number,
	filter: RunHistoryStatus = "all",
	page?: string,
) => hrefWith(`${automationPath(id)}/runs/${run}`, historySearch(filter, page))

export const automationRunPathOf = ({
	automation_id,
	run_id,
}: {
	readonly automation_id: string
	readonly run_id: string
}): string | undefined => {
	const prefix = `arun_${automation_id}_`
	if (!run_id.startsWith(prefix)) {
		return undefined
	}
	const run = readAutomationRunNumber(run_id.slice(prefix.length))
	return run === undefined ? undefined : automationRunPath(automation_id, run)
}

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
