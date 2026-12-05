import { automationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import type { AutomationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import type { JsonAutomationRun } from "./api.ts"
import { sources } from "./incoming-setup-paths.ts"

type FirstTurnStatus = NonNullable<JsonAutomationRun["first_turn"]>["status"]

const runBadges = {
	queued: ["Queued", "gray"],
	session_opened: ["Session opened", "blue"],
	running: ["Running", "blue"],
	waiting: ["Waiting", "yellow"],
	completed: ["Completed", "green"],
	skipped: ["Skipped", "gray"],
	cancelled: ["Cancelled", "gray"],
	failed: ["Failed", "red"],
	interrupted: ["Interrupted", "yellow"],
	terminated: ["Terminated", "red"],
} as const satisfies Record<AutomationRunOutcome, readonly [string, string]>

export const runResult = ({
	status,
	first_turn,
	error,
}: Pick<JsonAutomationRun, "status" | "error"> & {
	readonly first_turn?: { readonly status: FirstTurnStatus }
}) => {
	if (status === "started" && first_turn?.status === "requires_action") {
		return ["Needs input", "yellow"] as const
	}
	if (
		status === "failed" &&
		(error?.type === "agent_unavailable" || error?.type === "environment_unavailable")
	) {
		return ["Failed to start", "red"] as const
	}
	return runBadges[automationRunOutcome({ status, first_turn })]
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
