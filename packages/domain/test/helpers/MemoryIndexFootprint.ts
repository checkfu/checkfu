import { targetId } from "@alchemy.run/domain/CatchUp"
import { hash } from "fast-sha256"
import { Internals } from "@alchemy.run/domain/Model"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { CreateMemoryStore } from "../../src/Memory/CreateMemoryStore.command.ts"
import { DeleteMemory } from "../../src/Memory/DeleteMemory.command.ts"
import { DeleteMemoryDecision } from "../../src/Memory/DeleteMemory.decision.ts"
import { Memory } from "../../src/Memory/Memory.aggregate.ts"
import { MemoryId } from "../../src/Memory/Memory.id.ts"
import { MemoryIndex } from "../../src/Memory/MemoryIndex.view.ts"
import { MemoryStore } from "../../src/Memory/MemoryStore.aggregate.ts"
import type { MemoryStoreId } from "../../src/Memory/MemoryStore.id.ts"
import { WriteMemory } from "../../src/Memory/WriteMemory.command.ts"
import { WriteMemoryDecision } from "../../src/Memory/WriteMemory.decision.ts"

const encoder = new TextEncoder()
const decodeIndex = Schema.decodeUnknownSync(Schema.toCodecJson(MemoryIndex.State))
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length

export const memoryIndexFootprint = (storeId: MemoryStoreId) =>
	Effect.gen(function* () {
		const internals = yield* Internals
		const index = internals.views.get(MemoryIndex.viewName)
		if (index === undefined) {
			return yield* Effect.die(new Error("The Memory index is not hosted."))
		}
		const snapshot = yield* index.read(storeId)
		const state = snapshot.state === null ? null : decodeIndex(snapshot.state)
		return {
			entries: state?.entries.length ?? 0,
			layoutVersion: state?.layout_version ?? 0,
			stateBytes: jsonBytes(snapshot.state),
			snapshotBytes: jsonBytes(snapshot),
			checkpoints: Object.keys(snapshot.checkpoints).length,
			emitted: Object.keys(snapshot.emitted ?? {}).length,
		}
	})

export const memoryCase = (storeId: MemoryStoreId, slot: number) => {
	const path = `/note-${slot}.md`
	const digest = hash(encoder.encode(JSON.stringify([storeId, path])))
	const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	)
	return { path, memory: MemoryId.make(`mem_${hex}`) }
}

export const indexWrite = (storeId: MemoryStoreId, slot: number, layoutVersion: number) =>
	Effect.gen(function* () {
		const { path, memory } = memoryCase(storeId, slot)
		const writer = yield* WriteMemoryDecision
		const receipt = yield* writer.send(
			new WriteMemory({
				memory_id: memory,
				memory_store_id: storeId,
				path,
				content: "x",
				content_sha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
				content_size_bytes: 1,
				precondition: { type: "absent" },
				layout_version: layoutVersion,
				session_id: null,
			}),
		)
		return yield* settleIndex(storeId, memory, receipt.commits)
	})

const settleIndex = (
	storeId: MemoryStoreId,
	memory: MemoryId,
	commits: ReadonlyArray<{ readonly stream: string; readonly version: number }>,
) =>
	Effect.gen(function* () {
		const indexes = yield* MemoryIndex
		const commit = commits.find(({ stream }) => stream === `Memory/${memory}`)
		if (commit === undefined) {
			return yield* Effect.die(new Error("The Memory command did not commit an event."))
		}
		return (yield* indexes.snapshot(MemoryStore.ref(storeId), { atLeast: commit })).state
	})

export const replayMemoryCreate = (storeId: MemoryStoreId, slot: number) =>
	Effect.gen(function* () {
		const { memory } = memoryCase(storeId, slot)
		const { kernel, aggregates, views } = yield* Internals
		const events = aggregates.get(Memory.aggregateName)?.events
		const index = views.get(MemoryIndex.viewName)
		if (events === undefined || index === undefined) {
			return yield* Effect.die(new Error("The Memory source and index must be hosted."))
		}
		const [created] = yield* events(memory)
		if (created === undefined) {
			return yield* Effect.die(new Error("The original Memory write is missing."))
		}
		const history = yield* kernel.history(
			targetId({
				kind: "view",
				name: MemoryIndex.viewName,
				generation: kernel.generationOf("view", MemoryIndex.viewName),
				inPlace: kernel.inPlace("view", MemoryIndex.viewName),
			}),
			Memory.aggregateName,
			memory,
			[created],
		)
		const deliveries = history.flatMap(({ deliveries }) => deliveries)
		if (deliveries.length !== 1 || deliveries[0]?.key !== storeId) {
			return yield* Effect.die(new Error("The original Memory write must reach the store index."))
		}
		yield* index.receive(storeId, deliveries)
		return yield* memoryIndexFootprint(storeId)
	})

export const memoryIndexSample = (
	storeId: MemoryStoreId,
	distinct: boolean,
	samples: ReadonlyArray<number>,
) =>
	Effect.gen(function* () {
		const owners = yield* MemoryStore
		const remover = yield* DeleteMemoryDecision
		yield* owners.send(
			new CreateMemoryStore({
				memory_store_id: storeId,
				name: "Measured index",
				description: "",
			}),
		)
		const results: Array<Effect.Success<ReturnType<typeof memoryIndexFootprint>>> = []
		for (let cycle = 1; cycle <= Math.max(...samples); cycle++) {
			const slot = distinct ? cycle : 1
			const { memory } = memoryCase(storeId, slot)
			yield* indexWrite(storeId, slot, (cycle - 1) * 2)
			const removed = yield* remover.send(
				new DeleteMemory({
					memory_id: memory,
					memory_store_id: storeId,
					expected_content_sha256: null,
					session_id: null,
				}),
			)
			yield* settleIndex(storeId, memory, removed.commits)
			if (samples.includes(cycle)) {
				results.push(yield* memoryIndexFootprint(storeId))
			}
		}
		return results
	})
