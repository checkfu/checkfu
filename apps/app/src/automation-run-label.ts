import type { JsonAutomationRun } from "./api.ts"
import { sources } from "./incoming-setup-paths.ts"

type FirstTurnStatus = NonNullable<JsonAutomationRun["first_turn"]>["status"]

const firstTurnBadges = {
	running: ["Running", "blue"],
	requires_action: ["Needs input", "yellow"],
	completed: ["Completed", "green"],
	failed: ["Failed", "red"],
	interrupted: ["Interrupted", "yellow"],
	terminated: ["Terminated", "red"],
} as const satisfies Record<FirstTurnStatus, readonly [string, string]>

const workflowBadges = {
	queued: ["Queued", "gray"],
	running: ["Running", "blue"],
	waiting: ["Waiting", "yellow"],
	succeeded: ["Succeeded", "green"],
	skipped: ["Skipped", "gray"],
	cancelled: ["Cancelled", "gray"],
	failed: ["Failed", "red"],
} as const satisfies Record<
	Exclude<JsonAutomationRun["status"], "started">,
	readonly [string, string]
>

export const runResult = ({
	status,
	first_turn,
	error,
}: Pick<JsonAutomationRun, "status" | "error"> & {
	readonly first_turn?: { readonly status: FirstTurnStatus }
}) => {
	if (status === "started") {
		return first_turn === undefined
			? (["Starting", "blue"] as const)
			: firstTurnBadges[first_turn.status]
	}
	if (
		status === "failed" &&
		(error?.type === "agent_unavailable" || error?.type === "environment_unavailable")
	) {
		return ["Failed to start", "red"] as const
	}
	return workflowBadges[status]
}

const runTriggerLabels = {
	manual: "On request",
	platform: "Platform event",
	poll: "Polling",
} as const satisfies Record<Exclude<JsonAutomationRun["trigger"]["type"], "schedule">, string>

export const runSourceLabel = (
	type: keyof typeof runTriggerLabels,
	incoming: JsonAutomationRun["incoming"],
) => {
	if (incoming === undefined) {
		return runTriggerLabels[type]
	}
	const event = incoming.event ? ` · ${incoming.event}` : ""
	return sources[incoming.source] + event
}
