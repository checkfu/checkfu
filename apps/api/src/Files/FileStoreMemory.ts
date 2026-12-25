import { initialOwnerMarks } from "@checkfu/domain/Bytes"
import type { OwnerMarks } from "@checkfu/domain/Bytes"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { DEFAULT_STORAGE_SCOPE } from "../Placement.ts"
import { makeByteOwner } from "./ByteOwner.ts"
import {
	FileSizeMismatch,
	FileStore,
	FileStoreError,
	fileContentKey,
	filePrefix,
	partBytes,
	partCount,
	uploadLapsed,
} from "./FileStore.ts"
import type { PartUpload, PartUploadPlan, StoredBytes } from "./FileStore.ts"

const offline = () => new FileStoreError({ cause: new Error("store offline") })

const collect = (body: Stream.Stream<Uint8Array, FileStoreError>) =>
	Effect.map(Stream.runCollect(body), (chunks) => {
		const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0))
		let offset = 0
		for (const chunk of chunks) {
			bytes.set(chunk, offset)
			offset += chunk.byteLength
		}
		return bytes
	})

const hashed = (body: Stream.Stream<Uint8Array, FileStoreError>) =>
	Effect.gen(function* () {
		const digest = yield* Digest.Digest
		const bytes = yield* collect(body)
		return { bytes, sha256: yield* digest.digestHex(Digest.sha256, bytes) }
	}).pipe(Effect.provide(Digest.layerWebCrypto))

const storeNothingBefore = (): Effect.Effect<void, FileStoreError> => Effect.void

export const makeFileStoreMemory = (options?: { readonly scope?: string }) => {
	const scope = options?.scope ?? DEFAULT_STORAGE_SCOPE
	const objects = new Map<string, Uint8Array>()
	const marks = new Map<string, OwnerMarks>()
	const owners = new Map<string, ReturnType<typeof ownerOf>>()
	const uploads = new Map<
		string,
		{
			readonly plan: PartUploadPlan
			readonly reservation: number
			readonly parts: Map<number, Uint8Array>
			readonly joined?: StoredBytes
		}
	>()
	const live = (fileId: string) =>
		Effect.map(Clock.currentTimeMillis, (now) => {
			const held = uploads.get(fileId)
			if (held !== undefined && uploadLapsed(held.plan, now)) {
				uploads.delete(fileId)
				return undefined
			}
			return held
		})
	const viewOf = (fileId: string): PartUpload | null => {
		const held = uploads.get(fileId)
		return held === undefined
			? null
			: {
					...held.plan,
					reservation: held.reservation,
					uploaded: [...held.parts.keys()].toSorted((a, b) => a - b),
					...(held.joined === undefined ? {} : { joined: held.joined }),
				}
	}
	let failing = false
	let beforeStore: (stored: { readonly size: number }) => Effect.Effect<void, FileStoreError> =
		storeNothingBefore
	let afterPut: Effect.Effect<void> = Effect.void
	let writes = 0

	const online = Effect.suspend(() => (failing ? Effect.fail(offline()) : Effect.void))

	const ownerOf = (fileId: string) =>
		makeByteOwner({
			marks: Effect.sync(() => marks.get(fileId) ?? initialOwnerMarks),
			saveMarks: (next) =>
				Effect.andThen(
					online,
					Effect.sync(() => {
						marks.set(fileId, next)
					}),
				),
			removeAll: Effect.andThen(
				online,
				Effect.sync(() => {
					for (const key of objects.keys()) {
						if (key.startsWith(filePrefix(scope, fileId))) {
							objects.delete(key)
						}
					}
				}),
			),
		})

	const owning = (fileId: string) => {
		const existing = owners.get(fileId)
		if (existing !== undefined) {
			return existing
		}
		const owner = ownerOf(fileId)
		owners.set(fileId, owner)
		return owner
	}

	const layer = Layer.succeed(FileStore, {
		beginParts: (fileId, reservation, plan) =>
			owning(fileId).writeAlone(
				reservation,
				Effect.andThen(
					online,
					Effect.sync(() => {
						if (uploads.get(fileId)?.reservation !== reservation) {
							uploads.set(fileId, { plan, reservation, parts: new Map() })
						}
					}),
				),
			),
		partUpload: (fileId) =>
			Effect.andThen(
				online,
				Effect.map(live(fileId), () => viewOf(fileId)),
			),
		putPart: (fileId, part, body) =>
			Effect.gen(function* () {
				yield* online
				const held = yield* live(fileId)
				if (held === undefined) {
					return null
				}
				const bytes = yield* collect(body)
				const expected = partBytes(held.plan, part)
				if (bytes.byteLength !== expected) {
					return yield* new FileSizeMismatch({ declared: expected, received: bytes.byteLength })
				}
				held.parts.set(part, bytes)
				return viewOf(fileId)
			}),
		joinParts: (fileId) =>
			Effect.gen(function* () {
				yield* online
				const held = yield* live(fileId)
				const upload = viewOf(fileId)
				if (held === undefined || upload === null) {
					return { _tag: "Gone" as const }
				}
				if (held.joined !== undefined) {
					return { _tag: "Joined" as const, bytes: held.joined, upload }
				}
				const count = partCount(held.plan)
				const missing = Array.from({ length: count }, (_, index) => index + 1).filter(
					(part) => !held.parts.has(part),
				)
				if (missing.length > 0) {
					return { _tag: "Missing" as const, parts: missing }
				}
				const { bytes, sha256 } = yield* hashed(
					Stream.fromIterable(
						Array.from(
							{ length: count },
							(_, index) => held.parts.get(index + 1) ?? new Uint8Array(),
						),
					),
				)
				objects.set(fileContentKey(scope, fileId), bytes)
				const joined = { sha256, size: bytes.byteLength }
				uploads.set(fileId, { ...held, joined })
				return { _tag: "Joined" as const, bytes: joined, upload: { ...upload, joined } }
			}),
		put: (fileId, reservation, body, size) => {
			const key = fileContentKey(scope, fileId)
			return owning(fileId)
				.writeAlone(
					reservation,
					Effect.gen(function* () {
						yield* online
						const { bytes, sha256 } = yield* hashed(body)
						if (bytes.byteLength !== size) {
							objects.delete(key)
							return yield* new FileSizeMismatch({ declared: size, received: bytes.byteLength })
						}
						yield* Effect.suspend(() => beforeStore({ size: bytes.byteLength }))
						objects.set(key, bytes)
						writes += 1
						return { sha256, size: bytes.byteLength }
					}),
				)
				.pipe(Effect.tap(() => Effect.suspend(() => afterPut)))
		},
		measure: (body) =>
			Effect.map(hashed(body), ({ bytes, sha256 }) => ({ sha256, size: bytes.byteLength })),
		content: (fileId, range) =>
			Effect.andThen(
				online,
				Effect.sync(() => {
					const bytes = objects.get(fileContentKey(scope, fileId))
					if (bytes === undefined) {
						return null
					}
					const selected =
						range === undefined ? bytes : bytes.subarray(range.offset, range.offset + range.length)
					return Stream.sync(() => selected.slice())
				}),
			),
		read: (fileId, range) =>
			Effect.andThen(
				online,
				Effect.sync(() => {
					const bytes = objects.get(fileContentKey(scope, fileId))
					return bytes === undefined ? null : bytes.slice(range.offset, range.offset + range.length)
				}),
			),
		purge: (fileId) =>
			Effect.andThen(
				Effect.sync(() => uploads.delete(fileId)),
				owning(fileId).purge,
			),
		release: (fileId, reservation) =>
			Effect.suspend(() => {
				if (uploads.get(fileId)?.reservation === reservation) {
					uploads.delete(fileId)
				}
				return owning(fileId).release(reservation)
			}),
	})

	return {
		layer,
		objects,
		marks,
		writes: () => writes,
		setFailing: (value: boolean) => {
			failing = value
		},
		setBeforeStore: (
			effect:
				| Effect.Effect<void, FileStoreError>
				| ((stored: { readonly size: number }) => Effect.Effect<void, FileStoreError>),
		) => {
			beforeStore = Effect.isEffect(effect) ? () => effect : effect
		},
		setAfterPut: (effect: Effect.Effect<void>) => {
			afterPut = effect
		},
	}
}
