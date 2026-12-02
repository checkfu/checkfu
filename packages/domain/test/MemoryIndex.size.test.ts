import * as Domain from "@alchemy.run/domain"
import { describe, expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Memories } from "../src/Memories.model.ts"
import { MemoryId } from "../src/Memory/Memory.id.ts"
import { MemoryStoreId } from "../src/Memory/MemoryStore.id.ts"
import { memoryIndexSample } from "./helpers/MemoryIndexFootprint.ts"
import { MemoryIndexEntry } from "../src/Memory/MemoryIndex.view.ts"
import {
	MAX_MEMORIES_PER_STORE,
	MAX_MEMORY_PATH_LENGTH,
	MemoryPath,
} from "../src/Memory/MemoryTypes.ts"

const LIVE_INDEX_JSON_BUDGET_BYTES = 2 * 1024 * 1024 * 0.6

describe("memory index size", () => {
	it("keeps a full live index with the widest paths within its JSON budget", () => {
		const at = DateTime.makeUnsafe(Date.UTC(2026, 10, 24, 12, 0, 0, 123))
		const entries = Array.from({ length: MAX_MEMORIES_PER_STORE }, (_, slot) => {
			const suffix = slot.toString(16).padStart(4, "0")
			const path = `/${"€".repeat(MAX_MEMORY_PATH_LENGTH - 1 - suffix.length)}${suffix}`
			expect(Schema.is(MemoryPath)(path)).toBe(true)
			return {
				id: MemoryId.make(`mem_${suffix.padStart(64, "0")}`),
				path,
				content_sha256: "a".repeat(64),
				content_size_bytes: 100_000,
				created_at: at,
				updated_at: at,
			}
		})
		const state = Schema.encodeSync(
			Schema.toCodecJson(Schema.Struct({ entries: Schema.Array(MemoryIndexEntry) })),
		)({ entries })
		const bytes = new TextEncoder().encode(JSON.stringify(state)).length
		expect(bytes).toBeLessThan(LIVE_INDEX_JSON_BUDGET_BYTES)
	})

	it(
		"measures the stored checkpoint growth separately from live entries",
		{ timeout: 30_000 },
		() =>
			Effect.runPromise(
				Effect.gen(function* () {
					const samples = [1, 8, 32]
					const distinct = yield* memoryIndexSample(
						MemoryStoreId.make("memstore_distinct"),
						true,
						samples,
					)
					const repeated = yield* memoryIndexSample(
						MemoryStoreId.make("memstore_repeated"),
						false,
						samples,
					)
					expect(distinct.map(({ entries }) => entries)).toEqual([0, 0, 0])
					expect(repeated.map(({ entries }) => entries)).toEqual([0, 0, 0])
					expect(distinct.map(({ layoutVersion }) => layoutVersion)).toEqual([2, 16, 64])
					expect(distinct.map(({ stateBytes }) => stateBytes)).toEqual(
						repeated.map(({ stateBytes }) => stateBytes),
					)
					expect(distinct.map(({ checkpoints }) => checkpoints)).toEqual([1, 8, 32])
					expect(distinct.map(({ emitted }) => emitted)).toEqual([1, 8, 32])
					expect(repeated.map(({ checkpoints }) => checkpoints)).toEqual([1, 1, 1])
					expect(repeated.map(({ emitted }) => emitted)).toEqual([1, 1, 1])
					expect(distinct[2]?.snapshotBytes).toBeGreaterThan((repeated[2]?.snapshotBytes ?? 0) * 10)
					expect(repeated[2]?.snapshotBytes).toBeLessThan((repeated[0]?.snapshotBytes ?? 0) + 20)
				}).pipe(Effect.provide(Memories.layer(Layer.empty).pipe(Layer.provide(Domain.InMemory)))),
			),
	)
})
