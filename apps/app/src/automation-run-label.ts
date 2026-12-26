import { shortId } from "@checkfu/ui/format"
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
		return ["Waiting on you", "yellow"] as const
	}
	if (
		status === "failed" &&
		(error?.type === "agent_unavailable" || error?.type === "environment_unavailable")
	) {
		return ["Failed to start", "red"] as const
	}
	return runBadges[automationRunOutcome({ status, first_turn })]
}

/** What an approval's message is missing, for the person who answers it. */
export const missingValues = (wait: { readonly absent_references?: ReadonlyArray<string> }) =>
	wait.absent_references === undefined ? null : `No value for ${wait.absent_references.join(", ")}`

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
	const catalogName = incoming.catalog_source
		?.split("-")
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ")
	return (catalogName ?? sources[incoming.source]) + event
}

type NamedRun = Pick<JsonAutomationRun, "automation_id" | "automation_name" | "run">

export const workspaceRunLabels = (runs: ReadonlyArray<NamedRun>) => {
	const owners = new Map<string, string>()
	const sharedNames = new Set<string>()
	for (const { automation_id, automation_name } of runs) {
		if (automation_name !== undefined) {
			const owner = owners.get(automation_name)
			if (owner !== undefined && owner !== automation_id) {
				sharedNames.add(automation_name)
			}
			owners.set(automation_name, automation_id)
		}
	}
	return ({ automation_id, automation_name, run }: NamedRun) => {
		const name = automation_name ?? `Automation ${shortId(automation_id)}`
		const id = sharedNames.has(name) ? ` (${shortId(automation_id)})` : ""
		return `${name}${id} · Run #${run}`
	}
}
