import { SpanModelRequestStart } from "@checkfu/domain/Session/RecordModelRequestStart.command"
import { UserInterrupt } from "@checkfu/domain/Session/SendUserInterrupt.command"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { expect, it } from "vitest"
import { observeSessionPreviews } from "../src/Pi/PiEventPreviews.ts"
import type { PreviewPacket } from "../src/Harness/TurnPreviews.ts"
import { sessionPreviewOrder } from "../src/Http/SessionPreviewSource.ts"

it("indexes the text blocks of one reply and emits only a thinking start", async () => {
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "preview-fixture",
		model: "preview-fixture",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 123,
	}
	const stream = createAssistantMessageEventStream()
	const packets: Array<PreviewPacket> = []
	const request = { turn: 1, segment: 2 }
	const observed = observeSessionPreviews(stream, "sess_preview", request, (packet) =>
		packets.push(packet),
	)
	stream.push({ type: "text_delta", contentIndex: 0, delta: "First", partial })
	stream.push({ type: "thinking_start", contentIndex: 1, partial })
	stream.push({ type: "thinking_delta", contentIndex: 1, delta: "Internal", partial })
	stream.push({ type: "text_delta", contentIndex: 2, delta: "Sec", partial })
	stream.push({ type: "text_delta", contentIndex: 2, delta: "ond", partial })
	stream.push({ type: "done", reason: "stop", message: partial })
	const observedTypes: Array<string> = []
	for await (const event of observed) {
		observedTypes.push(event.type)
	}
	expect(observedTypes).toEqual([
		"text_delta",
		"thinking_start",
		"thinking_delta",
		"text_delta",
		"text_delta",
		"done",
	])

	const starts = packets.flatMap(({ event }) => (event.type === "event_start" ? [event.event] : []))
	const deltas = packets.flatMap(({ event, offset }) =>
		event.type === "event_delta" ? [{ ...event, offset }] : [],
	)
	expect(starts.map(({ type }) => type)).toEqual(["agent.message", "agent.thinking"])
	expect(packets.every((packet) => packet.request === request)).toBe(true)
	expect(deltas.map(({ event_id }) => event_id)).toEqual(Array(3).fill(starts[0]!.id))
	expect(deltas.map(({ delta, offset }) => [delta.index, delta.content.text, offset])).toEqual([
		[0, "First", 1],
		[1, "Sec", 2],
		[1, "ond", 3],
	])
})

it("keeps a bounded initial preview when provider deltas arrive ahead of their request", () => {
	const order = sessionPreviewOrder(SessionId.make("sess_preview"), ["agent.message"], true)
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
	const committed = new SpanModelRequestStart({
		model_request_start_id: "sess_preview:turn:1:req:1",
	})
	const ready = order.committed(committed, "start")
	expect(ready).toHaveLength(128)
	expect(ready[0]).toBe(start)
	expect(order.preview({ event: delta, offset: 151, request })).toEqual([])
})

it("fences previews if an interrupt commits before that request starts", () => {
	const order = sessionPreviewOrder(SessionId.make("sess_preview"), ["agent.message"], true)
	const request = { turn: 1, segment: 1 }
	const event = { type: "event_start", event: { type: "agent.message", id: "preview" } } as const
	const committed = new SpanModelRequestStart({
		model_request_start_id: "sess_preview:turn:1:req:1",
	})
	expect(order.preview({ event, offset: 0, request })).toEqual([])
	order.committed(new UserInterrupt(request), "interrupt")
	expect(order.committed(committed, "start")).toEqual([])
	expect(order.preview({ event, offset: 0, request })).toEqual([])
})
