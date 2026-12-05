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

export const toolUseEventId = (sessionId: string, toolUseId: string): string =>
	sessionEventId(sessionId, `tool_${toolUseId}`)

export const toolUseIdFromEvent = (sessionId: string, eventId: string): string => {
	const prefix = toolUseEventId(sessionId, "")
	return eventId.startsWith(prefix) ? eventId.slice(prefix.length) : eventId
}

export { modelEventId } from "@checkfu/harnesses/session-protocol"
