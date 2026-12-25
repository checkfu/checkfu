import type { SessionRunStatus } from "@checkfu/sdk/Api"
import type { AutomationLastRunOutcome } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SessionRunRecord, SessionRunSummaryOutboxPayload } from "./SessionStore.ts"

const decodeInterrupted = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ interrupted_by_user: Schema.optionalKey(Schema.Boolean) })),
)

/** Whether the event that settled a run says a person interrupted it: end_turn on the wire. */
export const interruptedByUser = (payloadJson: string): boolean =>
	Option.getOrUndefined(decodeInterrupted(payloadJson))?.interrupted_by_user === true

/**
 * The status a run is listed with, from its record and the stop reason of the event that settled it.
 * A terminated session ends its running turn: archiving it stops the run, a terminal error fails it.
 */
export const sessionRunStatus = (
	run: SessionRunRecord,
	stopType: string | undefined,
): SessionRunStatus => {
	if (run.status === "queued" || run.status === "running" || run.status === "stopped") {
		return run.status
	}
	if (run.status === "paused") {
		return "requires_action"
	}
	// A user interrupt is end_turn on the wire, but it stopped the run rather than completing it.
	if (run.settledBy !== null && interruptedByUser(run.settledBy.payloadJson)) {
		return "stopped"
	}
	switch (stopType) {
		case "requires_action":
			return "requires_action"
		case "end_turn":
		case "refusal":
			return "completed"
		case "retries_exhausted":
			return "failed"
		case undefined:
			return run.error === null ? "stopped" : "failed"
		default:
			return "stopped"
	}
}

/** How an Automation run ended whose session's first turn settled so: as the run's `first_turn` says it. */
export const automationOutcomeOf = ({
	status,
	stopReason,
}: Pick<SessionRunSummaryOutboxPayload, "status" | "stopReason">): AutomationLastRunOutcome => {
	if (stopReason === null) {
		return status === "failed" ? "failed" : "cancelled"
	}
	if (stopReason !== "end_turn") {
		return "failed"
	}
	return status === "stopped" ? "cancelled" : "succeeded"
}
