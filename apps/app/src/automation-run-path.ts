import type { AutomationRunStatus } from "@checkfu/sdk/AutomationRuns"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import type { RunHistoryStatus } from "./automation-run-filter.ts"
import { hrefWith } from "./effect-ui/Navigation.ts"
import { catalogOrigin } from "./catalog-navigation.ts"

export const readAutomationRunNumber = (raw: string): number | undefined => {
	const run = Number(raw)
	return /^[1-9][0-9]*$/u.test(raw) && run <= MAX_QUERY_INTEGER ? run : undefined
}

const historySearch = (filter: RunHistoryStatus, page?: string) => ({
	runs: filter === "all" ? undefined : filter,
	page,
})

export const automationPath = (id: string, filter: RunHistoryStatus = "all", page?: string) =>
	hrefWith(`/automations/${encodeURIComponent(id)}`, historySearch(filter, page))

export const automationDraftPath = (id: string, filter: RunHistoryStatus = "all", page?: string) =>
	hrefWith(automationPath(id), { draft: "1", ...historySearch(filter, page) })

export const automationVersionPath = (
	id: string,
	version: string | number,
	run?: number,
	filter: RunHistoryStatus = "all",
	page?: string,
) => hrefWith(automationPath(id), { version, run, ...historySearch(filter, page) })

export const automationRunFilesAnchor = (sessionId: string) => `run-files-${sessionId}`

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

/** A child run belongs to another Automation, which only its ID names. */
export const childRunPath = (run_id: string | undefined) =>
	run_id === undefined
		? undefined
		: automationRunPathOf({
				automation_id: run_id.slice("arun_".length, run_id.lastIndexOf("_")),
				run_id,
			})

const workspaceRunHistory = "/automations/runs"

export const workspaceRunHistoryPath = (status?: AutomationRunStatus, automationId?: string) =>
	hrefWith(workspaceRunHistory, { status, automation_id: automationId })

export const workspaceRunHistoryOrigin = (from: string | undefined) =>
	from === workspaceRunHistory ? from : catalogOrigin(from, workspaceRunHistory)
