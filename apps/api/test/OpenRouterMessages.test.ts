import { expect, it } from "vitest"
import {
	openRouterMessagesInit,
	openRouterMessagesResponse,
} from "../src/Harness/DeepSeek/OpenRouterMessages.ts"

it("preserves SDK effort and transport authority in the OpenRouter request", () => {
	const signal = new AbortController().signal
	const payload = {
		model: "deepseek/deepseek-v4.1-flash",
		thinking: { type: "enabled" },
		output_config: { effort: "high" },
		messages: [{ role: "user", content: "Test." }],
	}
	const routed = openRouterMessagesInit({
		signal,
		method: "POST",
		headers: {
			authorization: "Bearer fixture",
			"content-length": "100",
			"x-deepseek-harness-user-id": "private-id",
		},
		body: JSON.stringify(payload),
	})
	expect(routed.signal).toBe(signal)
	expect(routed.method).toBe("POST")
	expect(Object.fromEntries(new Headers(routed.headers))).toEqual({
		authorization: "Bearer fixture",
	})
	expect(JSON.parse(String(routed.body))).toEqual({ ...payload, thinking: { type: "adaptive" } })
})

it("normalizes nullable cache counters while keeping zero, cost, UTF-8 and SSE boundaries", async () => {
	const start =
		': heartbeat\r\nid: first\r\nevent: message_start\r\ndata: {"type":"message_start",\r\ndata: "message":{"usage":{"cache_read_input_tokens":null,"input_tokens":5}}}\r\n\r\n'
	const delta =
		'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"cache_read_input_tokens":0,"cache_creation_input_tokens":null,"output_tokens":7,"cost":0.000002}}\n\n'
	const text =
		'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"café"}}\n\n'
	const bytes = new TextEncoder().encode(start + text + delta)
	const chunked = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let offset = 0; offset < bytes.length; offset += 3) {
				controller.enqueue(bytes.slice(offset, offset + 3))
			}
			controller.close()
		},
	})
	const input = new Response(chunked, {
		headers: { "content-type": "text/event-stream", "content-length": String(bytes.length) },
	})
	const output = openRouterMessagesResponse(input)
	expect(output.headers.has("content-length")).toBe(false)
	const body = await output.text()
	expect(body).toContain(
		': heartbeat\nid: first\nevent: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
	)
	expect(body).toContain(text)
	expect(body).toContain(
		'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"cache_read_input_tokens":0,"output_tokens":7,"cost":0.000002}}\n\n',
	)
})
