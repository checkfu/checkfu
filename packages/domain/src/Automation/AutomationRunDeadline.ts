import * as Context from "effect/Context"
import * as Option from "effect/Option"
import { decodeGraph, DEFAULT_WORKFLOW_WAIT_SECONDS } from "./Graph.ts"

export const DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS = 24 * 60 * 60

export const AutomationRunDeadline = Context.Reference<number>("checkfu/AutomationRunDeadline", {
	defaultValue: () => DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS,
})

export const automationWaitDeadline = (deadline: number, executionDeadline: number | undefined) =>
	Math.min(deadline, executionDeadline ?? deadline)

export const workflowRunDeadlineSeconds = (graph: string | undefined, normalDeadline: number) => {
	const workflow = Option.getOrUndefined(decodeGraph(graph))
	let longest = 0
	for (const node of Object.values(workflow?.nodes ?? {})) {
		if ("guard" in node && node.guard !== undefined) {
			longest = Math.max(longest, DEFAULT_WORKFLOW_WAIT_SECONDS)
		}
		if (node.type === "wait") {
			longest = Math.max(longest, "for" in node ? node.for : node.until.timeout)
		} else if (node.type === "approve" || node.type === "run") {
			longest = Math.max(longest, node.timeout ?? DEFAULT_WORKFLOW_WAIT_SECONDS)
		} else if (node.type === "parallel") {
			longest = Math.max(
				longest,
				...Object.values(node.branches).map((branch) =>
					"start" in branch ? 0 : (branch.timeout ?? DEFAULT_WORKFLOW_WAIT_SECONDS),
				),
			)
		} else if (node.type === "each" && node.do.type === "run") {
			longest = Math.max(longest, node.do.timeout ?? DEFAULT_WORKFLOW_WAIT_SECONDS)
		}
	}
	// A shorter, explicitly imposed limit still truncates waits that exceed it.
	if (normalDeadline < DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS && longest > normalDeadline) {
		return normalDeadline
	}
	return normalDeadline + longest
}
