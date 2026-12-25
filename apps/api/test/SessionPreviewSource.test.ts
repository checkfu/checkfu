import { SessionId } from "@checkfu/domain/Session"
import { expect, it } from "vitest"
import { sessionPreviewOrder } from "../src/Http/SessionPreviewSource.ts"

it("keeps a bounded initial preview when provider deltas arrive ahead of their request", () => {
	const order = sessionPreviewOrder(SessionId.make("sess_preview"), ["agent.message"])
	const request = { turn: 1, segment: 1 }
	const start = { type: "event_start", event: { type: "agent.message", id: "preview" } } as const
	const delta = {
		type: "event_delta",
		event_id: "preview",
		delta: { type: "content_delta", index: 0, content: { type: "text", text: "x" } },
	} as const
	expect(order.preview({ event: start, offset: 0, request })).toEqual([])
	for (let offset = 1; offset <= 150; offset += 1) {
		expect(order.preview({ event: delta, offset, request })).toEqual([])
	}
	const ready = order.advance(1, {
		turn: 1,
		preview: {
			request_id: "sess_preview:turn:1:req:1",
			stopped_request_id: null,
			finished_message_id: null,
			finished_thinking_id: null,
		},
	})
	expect(ready).toHaveLength(128)
	expect(ready[0]).toBe(start)
	expect(order.preview({ event: delta, offset: 151, request })).toEqual([])
})

it("drops queued packets for an already stopped request", () => {
	const order = sessionPreviewOrder(SessionId.make("sess_preview"), ["agent.message"])
	const request = { turn: 1, segment: 1 }
	const event = { type: "event_start", event: { type: "agent.message", id: "preview" } } as const
	expect(order.preview({ event, offset: 0, request })).toEqual([])
	expect(
		order.advance(1, {
			turn: 1,
			preview: {
				request_id: null,
				stopped_request_id: "sess_preview:turn:1:req:1",
				finished_message_id: null,
				finished_thinking_id: null,
			},
		}),
	).toEqual([])
	expect(order.preview({ event, offset: 0, request })).toEqual([])
})

it("sends nothing of a preview after the message it led to", () => {
	const order = sessionPreviewOrder(SessionId.make("sess_preview"), ["agent.message"])
	const request = { turn: 1, segment: 1 }
	const start = { type: "event_start", event: { type: "agent.message", id: "preview" } } as const
	const delta = {
		type: "event_delta",
		event_id: "preview",
		delta: { type: "content_delta", index: 0, content: { type: "text", text: "x" } },
	} as const
	order.advance(1, {
		turn: 1,
		preview: {
			request_id: "sess_preview:turn:1:req:1",
			stopped_request_id: null,
			finished_message_id: null,
			finished_thinking_id: null,
		},
	})
	expect(order.preview({ event: start, offset: 0, request })).toEqual([start])
	expect(order.preview({ event: delta, offset: 1, request })).toEqual([delta])
	order.committed("preview")
	expect(order.preview({ event: delta, offset: 2, request })).toEqual([])
	expect(order.preview({ event: start, offset: 0, request })).toEqual([])
	expect(order.preview({ event: delta, offset: 1, request })).toEqual([])
})
