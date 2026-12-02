import { Buffer } from "node:buffer"
import { expect, it } from "@effect/vitest"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { buildArtifactVersion } from "../src/Artifacts/ArtifactFiles.ts"
import { ArtifactStore } from "../src/Artifacts/ArtifactStore.ts"
import { makeArtifactStoreMemory } from "../src/Artifacts/ArtifactStoreMemory.ts"
import { FileStore } from "../src/Files/FileStore.ts"
import { makeFileStoreMemory } from "../src/Files/FileStoreMemory.ts"

const range = { offset: 1, length: 2 }
const original = () => new Uint8Array([1, 2, 3, 4])
const partial = () => new Uint8Array([2, 3])

const requireValue = <A>(value: A | null): A => {
	if (value === null) {
		throw new Error("Expected a stored object.")
	}
	return value
}

const firstChunk = <E>(stream: Stream.Stream<Uint8Array, E> | null) =>
	Stream.runHead(requireValue(stream)).pipe(Effect.map(Option.getOrThrow))

it.effect("gives each in-memory File read its own bytes", () => {
	const memory = makeFileStoreMemory()
	return Effect.gen(function* () {
		const store = yield* FileStore
		const stored = yield* store.put("file", 1, Stream.make(original()), 4)
		const full = yield* store.content("file")
		const requested = { ...range }
		const heldRange = yield* store.content("file", requested)
		requested.offset = 0
		requested.length = 1

		const fullBytes = yield* firstChunk(full)
		fullBytes.fill(0)
		expect(yield* firstChunk(heldRange)).toEqual(partial())
		const rangeBytes = yield* firstChunk(heldRange)
		rangeBytes.fill(0)
		expect(yield* firstChunk(heldRange)).toEqual(partial())
		requireValue(yield* store.read("file", range)).fill(0)
		expect(yield* firstChunk(full)).toEqual(original())
		expect(yield* firstChunk(yield* store.content("file", range))).toEqual(partial())
		expect(yield* store.read("file", range)).toEqual(partial())
		expect(yield* store.measure(requireValue(yield* store.content("file")))).toEqual(stored)
		expect(yield* firstChunk(yield* store.content("file", { offset: 4, length: 0 }))).toEqual(
			new Uint8Array(),
		)
		expect(yield* store.content("missing")).toBeNull()
		expect(yield* store.read("missing", range)).toBeNull()
		expect(memory.writes()).toBe(1)
	}).pipe(Effect.provide(memory.layer))
})

it.effect("gives each in-memory Artifact read its own bytes", () => {
	const memory = makeArtifactStoreMemory()
	return Effect.gen(function* () {
		const store = yield* ArtifactStore
		const digest = yield* Digest.Digest
		const hash = yield* digest.digestHex(Digest.sha256, original())
		expect(yield* store.putBlob("artifact", hash, Stream.make(original()), 4, 1)).toBe("stored")
		const full = yield* store.blobStream("artifact", hash)
		const requested = { ...range }
		const heldRange = yield* store.blobStream("artifact", hash, requested)
		requested.offset = 0
		requested.length = 1

		requireValue(yield* store.getBlob("artifact", hash)).fill(0)
		expect(yield* firstChunk(full)).toEqual(original())
		const fullBytes = yield* firstChunk(full)
		fullBytes.fill(0)
		expect(yield* firstChunk(heldRange)).toEqual(partial())
		const rangeBytes = yield* firstChunk(heldRange)
		rangeBytes.fill(0)
		expect(yield* firstChunk(heldRange)).toEqual(partial())
		requireValue(yield* store.getBlob("artifact", hash, range)).fill(0)
		expect(yield* firstChunk(full)).toEqual(original())
		const reread = requireValue(yield* store.getBlob("artifact", hash))
		expect(reread).toEqual(original())
		expect(yield* digest.digestHex(Digest.sha256, reread)).toBe(hash)
		expect(yield* store.getBlob("artifact", hash, range)).toEqual(partial())
		expect(yield* store.getBlob("artifact", hash, { offset: 4, length: 0 })).toEqual(
			new Uint8Array(),
		)
		expect(yield* store.blobSize("artifact", hash)).toBe(4)
		expect(yield* store.getBlob("missing", hash)).toBeNull()
		expect(yield* store.blobStream("missing", hash, range)).toBeNull()
		expect(memory.blobReads()).toBe(9)
	}).pipe(Effect.provide([memory.layer, Digest.layerWebCrypto]))
})

it.effect("stores Artifact stage bytes independently of a caller's Node Buffer", () => {
	const memory = makeArtifactStoreMemory()
	return Effect.gen(function* () {
		const store = yield* ArtifactStore
		const digest = yield* Digest.Digest
		const built = yield* buildArtifactVersion(digest, [{ path: "payload", content: "ABCD" }])
		const [blob] = built.blobs
		if (blob === undefined) {
			throw new Error("Expected a staged Artifact blob.")
		}
		const buffer = Buffer.from(blob.bytes)
		yield* store.stage("artifact", { ...built, blobs: [{ ...blob, bytes: buffer }] }, 1)
		buffer.fill(0)
		const full = requireValue(yield* store.getBlob("artifact", blob.sha256))
		expect(full).toEqual(new Uint8Array([65, 66, 67, 68]))
		full.fill(0)
		const ranged = yield* firstChunk(yield* store.blobStream("artifact", blob.sha256, range))
		expect(ranged).toEqual(new Uint8Array([66, 67]))
		ranged.fill(0)
		const reread = requireValue(yield* store.getBlob("artifact", blob.sha256))
		expect(yield* digest.digestHex(Digest.sha256, reread)).toBe(blob.sha256)
	}).pipe(Effect.provide([memory.layer, Digest.layerWebCrypto]))
})
