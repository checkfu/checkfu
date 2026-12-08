import * as Context from "effect/Context"
import * as Option from "effect/Option"
import { decodeGraph } from "./Graph.ts"

export const DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS = 24 * 60 * 60

export const AutomationRunDeadline = Context.Reference<number>("checkfu/AutomationRunDeadline", {
	defaultValue: () => DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS,
})

export const automationWaitDeadline = (deadline: number, executionDeadline: number | undefined) =>
	Math.min(deadline, executionDeadline ?? deadline)

export const workflowRunDeadlineSeconds = (graph: string | undefined, normalDeadline: number) => {
	if (normalDeadline !== DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS) {
		return normalDeadline
	}
	const workflow = Option.getOrUndefined(decodeGraph(graph))
	let longest = 0
	for (const node of Object.values(workflow?.nodes ?? {})) {
		if (node.type === "wait") {
			longest = Math.max(longest, "for" in node ? node.for : node.until.timeout)
		} else if (node.type === "approve") {
			longest = Math.max(longest, node.timeout ?? 0)
		} else if (node.type === "run") {
			longest = Math.max(longest, node.timeout ?? 0)
		} else if (node.type === "parallel") {
			longest = Math.max(
				longest,
				...Object.values(node.branches).map((branch) =>
					"start" in branch ? 0 : (branch.timeout ?? 0),
				),
			)
		} else if (node.type === "each" && node.do.type === "run") {
			longest = Math.max(longest, node.do.timeout ?? 0)
		}
	}
	return longest > normalDeadline ? longest + normalDeadline : normalDeadline
}
