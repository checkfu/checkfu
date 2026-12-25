import { DateTime, Option, Schema } from "effect"
import { automationWaitDeadline } from "@checkfu/domain/Automation"
import { openWaitOf, parseRunPosition } from "./AutomationRunRecords.ts"
import type { AutomationRunDetailsRecord } from "./AutomationRuntimeStore.ts"
import type { AutomationRunMeta, RunWaitRecord } from "./AutomationStore.ts"

const decodeSavedAnswer = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ resolution: Schema.String })),
)

/** The answer a wait ended with, or undefined while it is open or when it ended without one. */
export const savedAnswer = (saved: RunWaitRecord | null): string | undefined =>
	saved === null || saved.status !== "resolved" || saved.signalPayloadJson === null
		? undefined
		: Option.getOrUndefined(decodeSavedAnswer(saved.signalPayloadJson))?.resolution

const instant = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at))

const nounOf = (kind: string): string | undefined => {
	switch (kind) {
		case "approval":
			return "approval"
		case "signal":
			return "wait for a signal"
		case "delay":
			return "wait"
		default:
			return undefined
	}
}

const endedWait = (node: string, saved: RunWaitRecord | null): string | undefined => {
	const noun = saved === null ? undefined : nounOf(saved.kind)
	if (saved === null || noun === undefined) {
		return undefined
	}
	if (saved.status === "timed_out") {
		const when = saved.resolvedAt === null ? "" : ` at ${instant(saved.resolvedAt)}`
		return `The ${noun} at step ${node} ${saved.kind === "delay" ? "ended" : "expired"}${when}.`
	}
	switch (savedAnswer(saved)) {
		case "approved":
		case "declined":
			return `The approval at step ${node} was already ${savedAnswer(saved)}.`
		case "received":
			return `The signal for step ${node} was already received.`
		case "cancelled":
			return `The ${noun} at step ${node} was cancelled.`
		default:
			return undefined
	}
}

/** What a run does now and what a caller who wants it to go on can do. */
export const runStanding = (
	subject: "run" | "branch",
	meta: Pick<AutomationRunMeta, "status">,
	details: Pick<AutomationRunDetailsRecord, "position_json" | "cancel_requested">,
): string => {
	if (meta.status === "cancelled" || details.cancel_requested) {
		return `The ${subject} was cancelled. Start a new run to go on.`
	}
	if (meta.status === "completed") {
		return `The ${subject} has finished. Read the run for its result.`
	}
	if (meta.status === "failed") {
		return `The ${subject} has failed. Read the run for its error.`
	}
	const position = parseRunPosition(details.position_json)
	const wait = openWaitOf(meta, position)
	if (wait === null) {
		return meta.status === "waiting"
			? `The ${subject} waits for a branch or a child run. To answer a branch, send its branch_id from the run's branch_waits.`
			: `The ${subject} is going on. Read the run to see its current step.`
	}
	const step = `step ${wait.node}${wait.visit === undefined || wait.visit === 1 ? "" : `, visit ${wait.visit},`}`
	const until = instant(automationWaitDeadline(wait.deadline_at, position.execution_deadline))
	switch (wait.kind) {
		case "approval":
			return `The ${subject} waits for an approval at ${step} until ${until}.`
		case "signal":
			return `The ${subject} waits for a signal at ${step} until ${until}. Resume it with its signal token.`
		case "delay":
			return `The ${subject} waits at ${step} until ${until} and then goes on by itself.`
	}
}

/** Why an answer to the named step cannot be taken: how that wait ended, then what the run does now. */
export const waitRefusal = (
	subject: "run" | "branch",
	node: string,
	saved: RunWaitRecord | null,
	meta: Pick<AutomationRunMeta, "status">,
	details: Pick<AutomationRunDetailsRecord, "position_json" | "cancel_requested">,
): string =>
	[
		endedWait(node, saved) ?? `The ${subject} does not wait for this answer at step ${node}.`,
		runStanding(subject, meta, details),
	].join(" ")
