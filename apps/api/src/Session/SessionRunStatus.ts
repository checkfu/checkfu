import type { SessionRunStatus } from "@checkfu/sdk/Api"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { SessionRunRecord } from "./SessionStore.ts"

const decodeInterrupted = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ interrupted_by_user: Schema.optionalKey(Schema.Boolean) })),
)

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
	if (
		run.settledBy !== null &&
		Option.getOrUndefined(decodeInterrupted(run.settledBy.payloadJson))?.interrupted_by_user ===
			true
	) {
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
