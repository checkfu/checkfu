import { describe, expect, it } from "vitest"
import { storeInParts } from "../src/Workspace/PartUpload.ts"

const bodyOf = (chunks: ReadonlyArray<ReadonlyArray<number>>, cancelled?: () => void) => {
	let next = 0
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks[next]
			next += 1
			if (chunk === undefined) {
				controller.close()
			} else {
				controller.enqueue(Uint8Array.from(chunk))
			}
		},
		cancel() {
			cancelled?.()
		},
	})
}

const makeStore = (failPart?: number) => {
	const state = {
		object: undefined as ReadonlyArray<number> | undefined,
		puts: 0,
		begun: 0,
		aborted: 0,
		parts: [] as Array<ReadonlyArray<number>>,
	}
	return {
		state,
		put: async (bytes: Uint8Array) => {
			state.puts += 1
			state.object = [...bytes]
		},
		begin: async () => {
			state.begun += 1
			return {
				uploadPart: async (partNumber: number, bytes: Uint8Array) => {
					if (partNumber === failPart) {
						throw new Error("part refused")
					}
					state.parts.push([...bytes])
					return [...bytes]
				},
				complete: async (parts: ReadonlyArray<ReadonlyArray<number>>) => {
					state.object = parts.flat()
				},
				abort: async () => {
					state.aborted += 1
				},
			}
		},
	}
}

describe("storing a body of unknown length in parts", () => {
	it("puts a body that fits in one part whole, an empty one too", async () => {
		for (const chunks of [
			[],
			[
				[1, 2],
				[3, 4],
			],
		]) {
			const store = makeStore()
			expect(
				await storeInParts({ body: bodyOf(chunks), partBytes: 4, maxBytes: 100, ...store }),
			).toBe(chunks.flat().length)
			expect(store.state).toMatchObject({ object: chunks.flat(), puts: 1, begun: 0 })
		}
	})

	it("stores a longer body in equal parts and a last shorter one, whatever the chunks", async () => {
		const store = makeStore()
		const chunks = [[1, 2, 3], [4, 5, 6, 7, 8, 9], [10]]
		expect(
			await storeInParts({ body: bodyOf(chunks), partBytes: 4, maxBytes: 100, ...store }),
		).toBe(10)
		expect(store.state).toMatchObject({
			object: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
			parts: [
				[1, 2, 3, 4],
				[5, 6, 7, 8],
				[9, 10],
			],
			puts: 0,
			begun: 1,
			aborted: 0,
		})
	})

	it("stops reading a body over the limit and leaves the object as it was", async () => {
		const store = makeStore()
		let cancelled = false
		const body = bodyOf([[1, 2, 3, 4], [5, 6, 7, 8], [9], [10, 11]], () => {
			cancelled = true
		})
		expect(await storeInParts({ body, partBytes: 4, maxBytes: 8, ...store })).toBeNull()
		expect(cancelled).toBe(true)
		expect(store.state).toMatchObject({ object: undefined, puts: 0, aborted: 1 })
	})

	it("gives up the parts already stored when one is refused", async () => {
		const store = makeStore(2)
		await expect(
			storeInParts({
				body: bodyOf([[1, 2, 3, 4, 5, 6, 7, 8, 9]]),
				partBytes: 4,
				maxBytes: 100,
				...store,
			}),
		).rejects.toThrow("part refused")
		expect(store.state).toMatchObject({ object: undefined, aborted: 1 })
	})
})
