import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { APIConnectionError } from "./Errors.ts"

export const collectBinaryContent = <E>(
	stream: Stream.Stream<Uint8Array, E>,
	maxBytes: number,
	label: string,
) =>
	Effect.suspend(() => {
		let bytes = new Uint8Array(0)
		let size = 0
		let reads = 0
		return stream.pipe(
			Stream.runForEach(
				Effect.fn(function* (chunk) {
					reads += 1
					if (reads % 512 === 0) {
						yield* Effect.sleep("1 milli")
					}
					if (chunk.byteLength === 0) {
						return
					}
					const nextSize = size + chunk.byteLength
					if (nextSize > maxBytes) {
						return yield* new APIConnectionError({
							message: `${label} exceeds ${maxBytes} bytes.`,
							transient: false,
						})
					}
					if (nextSize > bytes.byteLength) {
						const next = new Uint8Array(
							Math.min(maxBytes, Math.max(nextSize, bytes.byteLength * 2)),
						)
						next.set(bytes.subarray(0, size))
						bytes = next
					}
					bytes.set(chunk, size)
					size = nextSize
				}),
			),
			Effect.map(() => (size === bytes.byteLength ? bytes : bytes.slice(0, size))),
		)
	})
