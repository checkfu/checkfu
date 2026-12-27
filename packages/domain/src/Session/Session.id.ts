import { MAX_IDENTIFIER_LENGTH } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const SessionId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
).pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const sessionEventId = (sessionId: string, position: string | number): string =>
	`sevt_${sessionId}_${position}`

// Each send command records one user event, and its command ID survives view replay.
export const submittedSessionEventId = (sessionId: string, commandId: string): string =>
	sessionEventId(sessionId, `input_${commandId.slice(4)}`)

/** Forks retain source event IDs. Only a recognized foreign terminal event belongs to the source. */
export const isInheritedSessionEnd = (
	sessionId: string,
	type: string,
	eventId: string,
): boolean => {
	if (type !== "session.archived" && type !== "session.status_terminated") {
		return false
	}
	const position = eventId.lastIndexOf("_input_")
	return (
		position > "sevt_sess_".length &&
		eventId.startsWith("sevt_sess_") &&
		eventId.slice(0, position + 1) !== sessionEventId(sessionId, "")
	)
}

// A run is one turn of its session, so its ID names the turn.
export const sessionRunId = (sessionId: string, turn: number): string => `srun_${sessionId}_${turn}`

export const turnOfSessionRunId = (sessionId: string, runId: string): number | null => {
	const prefix = sessionRunId(sessionId, 0).slice(0, -1)
	const turn = runId.startsWith(prefix) ? Number(runId.slice(prefix.length)) : Number.NaN
	return Number.isSafeInteger(turn) && turn >= 1 && sessionRunId(sessionId, turn) === runId
		? turn
		: null
}

export const toolUseEventId = (sessionId: string, toolUseId: string): string =>
	sessionEventId(sessionId, `tool_${toolUseId}`)

export const toolUseIdFromEvent = (sessionId: string, eventId: string): string => {
	const prefix = toolUseEventId(sessionId, "")
	return eventId.startsWith(prefix) ? eventId.slice(prefix.length) : eventId
}

export { modelEventId } from "@checkfu/pi/session-protocol"
