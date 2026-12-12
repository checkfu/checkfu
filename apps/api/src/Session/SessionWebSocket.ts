import * as Schema from "effect/Schema"
import type { SessionEventRow } from "./SessionStore.ts"

export const SessionWebSocketClientFrame = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("ping"),
	}),
	Schema.Struct({
		type: Schema.Literal("subscribe"),
		after_seq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	}),
	Schema.Struct({
		type: Schema.Literal("user.message"),
		text: Schema.String.check(Schema.isMinLength(1)),
		client_event_id: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		type: Schema.Literal("user.custom_tool_result"),
		custom_tool_use_id: Schema.String.check(Schema.isMinLength(1)),
		content: Schema.Array(
			Schema.Struct({
				type: Schema.Literal("text"),
				text: Schema.String,
			}),
		),
		is_error: Schema.optionalKey(Schema.Boolean),
	}),
])
export type SessionWebSocketClientFrame = typeof SessionWebSocketClientFrame.Type

const decodeClientFrame = Schema.decodeOption(Schema.fromJsonString(SessionWebSocketClientFrame))

export const parseSessionWebSocketFrame = (
	raw: string | ArrayBuffer,
): SessionWebSocketClientFrame | null => {
	const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw)
	const parsed = decodeClientFrame(text)
	return parsed._tag === "Some" ? parsed.value : null
}

export const formatSessionWebSocketEventFrame = (event: SessionEventRow): string =>
	JSON.stringify({
		type: "event",
		seq: event.seq,
		event_id: event.eventId,
		turn: event.turn,
		event_type: event.type,
		payload: event.payloadJson,
		created_at: event.createdAt,
	})

export const formatSessionWebSocketPongFrame = (nowMs: number): string =>
	JSON.stringify({ type: "pong", timestamp: nowMs })

export const formatSessionWebSocketErrorFrame = (message: string): string =>
	JSON.stringify({ type: "error", message })

export const SESSION_WS_PATH_RE = /^\/v1\/sessions\/([^/]+)\/ws$/u

export const extractSessionWebSocketId = (pathname: string): string | null => {
	const match = SESSION_WS_PATH_RE.exec(pathname)
	const raw = match?.[1]
	if (raw === undefined || raw.length === 0) {
		return null
	}
	try {
		return decodeURIComponent(raw)
	} catch {
		return null
	}
}
