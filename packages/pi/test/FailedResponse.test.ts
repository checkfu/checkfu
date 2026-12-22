import { expect, it, vi } from "vitest"
import { readFailedResponse } from "../src/Providers/FailedResponse.ts"

const encoder = new TextEncoder()
const failed = (body: ReadableStream<Uint8Array>) =>
	new Response(body, { status: 429, headers: { "request-id": "req_42" } })
const unavailable = {
	status: 429,
	requestId: "req_42",
	message: "Provider error body unavailable.",
}

it("decodes split Unicode and redacts only a complete provider error", async () => {
	const text = JSON.stringify({
		error: { type: "bad_request", message: "東京 sk-live-abcdef123456" },
	})
	const original = failed(
		new ReadableStream({
			start(controller) {
				for (const byte of encoder.encode(text)) {
					controller.enqueue(Uint8Array.of(byte))
				}
				controller.close()
			},
		}),
	)
	expect(await readFailedResponse(original.clone())).toEqual({
		status: 429,
		requestId: "req_42",
		message: "東京 [redacted]",
		errorType: "bad_request",
	})
	expect(await original.text()).toBe(text)
})

it("stops pulling an oversized response without waiting for its sibling", async () => {
	let pulls = 0
	const original = failed(
		new ReadableStream({
			pull(controller) {
				controller.enqueue(encoder.encode("private".padEnd(1024, "x")))
				if (++pulls === 128) {
					controller.close()
				}
			},
		}),
	)
	expect(await readFailedResponse(original.clone())).toEqual(unavailable)
	expect(pulls).toBeLessThan(128)
	expect((await original.bytes()).length).toBe(128 * 1024)
})

it("discards a partial response at the deadline and leaves the original readable", async () => {
	vi.useFakeTimers()
	try {
		const stream = new TransformStream<Uint8Array, Uint8Array>()
		const writer = stream.writable.getWriter()
		const original = failed(stream.readable)
		const clone = original.clone()
		const pending = readFailedResponse(clone)
		await writer.write(encoder.encode("private fragment"))
		await vi.advanceTimersByTimeAsync(1000)
		expect(clone.body?.locked).toBe(false)
		expect(await pending).toEqual(unavailable)
		expect(vi.getTimerCount()).toBe(0)
		await writer.close()
		expect(await original.text()).toBe("private fragment")
	} finally {
		vi.useRealTimers()
	}
})

it("discards partial data on reader errors and rejects invalid request IDs", async () => {
	const response = failed(
		new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode("partial"))
			},
			pull(controller) {
				controller.error(new Error("read failed"))
			},
		}),
	)
	response.headers.set("request-id", "invalid token")
	expect(await readFailedResponse(response)).toEqual({ status: 429, message: unavailable.message })
	expect(response.body?.locked).toBe(false)
})
