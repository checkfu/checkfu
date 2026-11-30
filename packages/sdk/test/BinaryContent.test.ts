import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Stream from "effect/Stream"
import { collectBinaryContent } from "../src/BinaryContent.ts"
import { streamResponseBody } from "../src/Transport.ts"

it("returns only the written bytes, including when they exactly fill the limit", async () => {
	for (const limit of [5, 8]) {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Uint8Array.of(0, 255, 1))
				controller.enqueue(new Uint8Array())
				controller.enqueue(Uint8Array.of(2, 128))
				controller.close()
			},
		})
		const response = HttpClientResponse.fromWeb(
			HttpClientRequest.get("http://localhost/content"),
			new Response(body),
		)
		const bytes = await Effect.runPromise(collectBinaryContent(response, limit, "Content"))
		expect(bytes).toEqual(Uint8Array.of(0, 255, 1, 2, 128))
		expect(bytes.buffer.byteLength).toBe(5)
	}
})

it("streams binary responses on demand and releases the source when the consumer stops", async () => {
	const firstByte = Promise.withResolvers<void>()
	const resumeConsumer = Promise.withResolvers<void>()
	const finishCancellation = Promise.withResolvers<void>()
	let pulls = 0
	let cancelled = 0
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				pulls += 1
				controller.enqueue(Uint8Array.of(pulls))
				if (pulls === 4) {
					controller.close()
				}
			},
			cancel() {
				cancelled += 1
				return finishCancellation.promise
			},
		},
		{ highWaterMark: 0 },
	)
	const response = HttpClientResponse.fromWeb(
		HttpClientRequest.get("http://localhost/content"),
		new Response(body),
	)
	const consumed: Array<number> = []
	const download = Effect.runPromise(
		streamResponseBody(response).pipe(
			Stream.take(2),
			Stream.runForEach((chunk) =>
				Effect.promise(async () => {
					consumed.push(...chunk)
					if (consumed.length === 1) {
						firstByte.resolve()
						await resumeConsumer.promise
					}
				}),
			),
		),
	)
	try {
		await firstByte.promise
		expect(pulls).toBe(1)
		expect(consumed).toEqual([1])
		resumeConsumer.resolve()
		await download
		expect(pulls).toBe(2)
		expect(consumed).toEqual([1, 2])
		expect(cancelled).toBe(1)
		expect(body.locked).toBe(false)
	} finally {
		resumeConsumer.resolve()
		finishCancellation.resolve()
	}
})
