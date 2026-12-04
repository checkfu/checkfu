import type { JsonAutomationRun } from "./api.ts"

type FirstTurnStatus = NonNullable<JsonAutomationRun["first_turn"]>["status"]

const runBadges = {
	running: ["Running", "blue"],
	requires_action: ["Needs input", "yellow"],
	completed: ["Completed", "green"],
	failed: ["Failed", "red"],
	interrupted: ["Interrupted", "yellow"],
	terminated: ["Terminated", "red"],
} as const satisfies Record<FirstTurnStatus, readonly [string, string]>

export const runResult = ({
	status,
	first_turn,
}: Pick<JsonAutomationRun, "status"> & {
	readonly first_turn?: { readonly status: FirstTurnStatus }
}) => {
	if (status === "failed") {
		return ["Failed to start", "red"] as const
	}
	if (first_turn === undefined) {
		return ["Starting", "blue"] as const
	}
	return runBadges[first_turn.status]
}
