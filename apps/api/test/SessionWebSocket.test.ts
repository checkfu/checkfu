import { describe, expect, it } from "vitest"
import {
	extractSessionWebSocketId,
	formatSessionWebSocketErrorFrame,
	formatSessionWebSocketEventFrame,
	formatSessionWebSocketPongFrame,
	parseSessionWebSocketFrame,
} from "../src/Session/SessionWebSocket.ts"

describe("Session WebSocket protocol helpers", () => {
	it("extracts URL-encoded session IDs from /v1/sessions/:id/ws", () => {
		expect(extractSessionWebSocketId("/v1/sessions/sess_abc123/ws")).toBe("sess_abc123")
		expect(extractSessionWebSocketId("/v1/sessions/sess%201/ws")).toBe("sess 1")
		expect(extractSessionWebSocketId("/v1/sessions/sess_1/events")).toBeNull()
		expect(extractSessionWebSocketId("/v1/sessions//ws")).toBeNull()
	})

	it("parses valid client frames and rejects malformed frames", () => {
		expect(parseSessionWebSocketFrame(JSON.stringify({ type: "ping" }))).toEqual({ type: "ping" })
		expect(
			parseSessionWebSocketFrame(JSON.stringify({ type: "subscribe", after_seq: 12 })),
		).toEqual({ type: "subscribe", after_seq: 12 })
		expect(
			parseSessionWebSocketFrame(
				JSON.stringify({ type: "user.message", text: "Hello", client_event_id: "evt_1" }),
			),
		).toEqual({ type: "user.message", text: "Hello", client_event_id: "evt_1" })
		expect(
			parseSessionWebSocketFrame(
				JSON.stringify({
					type: "user.custom_tool_result",
					custom_tool_use_id: "call_1",
					content: [{ type: "text", text: "ok" }],
				}),
			),
		).toEqual({
			type: "user.custom_tool_result",
			custom_tool_use_id: "call_1",
			content: [{ type: "text", text: "ok" }],
		})
		expect(parseSessionWebSocketFrame("not-json")).toBeNull()
		expect(
			parseSessionWebSocketFrame(JSON.stringify({ type: "user.message", text: "" })),
		).toBeNull()
	})

	it("formats event, pong, and error server frames", () => {
		const eventFrame = JSON.parse(
			formatSessionWebSocketEventFrame({
				seq: 4,
				eventId: "sevt_4",
				turn: 1,
				type: "agent.message",
				payloadJson: '{"text":"hi"}',
				spilloverR2Key: null,
				bytes: 13,
				commitId: null,
				createdAt: 1_700_000_000_000,
			}),
		)
		expect(eventFrame).toMatchObject({
			type: "event",
			seq: 4,
			event_id: "sevt_4",
			event_type: "agent.message",
		})
		expect(JSON.parse(formatSessionWebSocketPongFrame(123))).toEqual({
			type: "pong",
			timestamp: 123,
		})
		expect(JSON.parse(formatSessionWebSocketErrorFrame("bad frame"))).toEqual({
			type: "error",
			message: "bad frame",
		})
	})
})
