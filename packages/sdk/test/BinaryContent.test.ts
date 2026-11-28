import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { collectBinaryContent } from "../src/BinaryContent.ts"

it("returns only the written bytes, including when they exactly fill the limit", async () => {
	for (const limit of [5, 8]) {
		const stream = Stream.make(Uint8Array.of(0, 255, 1), new Uint8Array(), Uint8Array.of(2, 128))
		const bytes = await Effect.runPromise(collectBinaryContent(stream, limit, "Content"))
		expect(bytes).toEqual(Uint8Array.of(0, 255, 1, 2, 128))
		expect(bytes.buffer.byteLength).toBe(5)
	}
})
