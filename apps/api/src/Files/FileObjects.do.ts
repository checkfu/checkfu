import { FileObjects } from "../Files/ByteObjects.ts"
import { initialOwnerMarks } from "@checkfu/domain/Bytes"
import type { OwnerMarks } from "@checkfu/domain/Bytes"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import { ArtifactBucket, deleteUntilEmpty } from "../Artifacts/ArtifactStore.ts"
import { placedStub, placement, storageScope, storageScopeOf } from "../Placement.ts"
import { BytesPurged, ReservationStale, makeByteOwner } from "./ByteOwner.ts"
import {
	FileSizeMismatch,
	FileStore,
	FileStoreError,
	fileContent,
	fileContentKey,
	fileRange,
	filePrefix,
	partBytes,
	partCount,
	uploadLapsed,
} from "./FileStore.ts"
import type { PartsJoined, PartUpload, PartUploadPlan, StoredBytes } from "./FileStore.ts"

const LIST_PAGE_SIZE = 1000

const MARKS_KEY = "marks"
const UPLOAD_KEY = "upload"
const PART_PREFIX = "upload-part:"
const partKey = (part: number) => `${PART_PREFIX}${String(part).padStart(6, "0")}`

interface StoredPartUpload {
	readonly plan: PartUploadPlan
	readonly reservation: number
	readonly uploadId: string
	readonly joined?: StoredBytes
}

interface StoredPart {
	readonly partNumber: number
	readonly etag: string
}

const collectUpTo = (body: ReadableStream<Uint8Array>, limit: number) =>
	Effect.tryPromise({
		try: async () => {
			const chunks: Array<Uint8Array> = []
			let size = 0
			for await (const chunk of body) {
				size += chunk.byteLength
				if (size > limit) {
					await body.cancel().catch(() => undefined)
					return { size }
				}
				chunks.push(chunk)
			}
			const bytes = new Uint8Array(size)
			let offset = 0
			for (const chunk of chunks) {
				bytes.set(chunk, offset)
				offset += chunk.byteLength
			}
			return { size, bytes }
		},
		catch: storeError,
	})

const storeError = (cause: unknown) => new FileStoreError({ cause })

declare global {
	interface Crypto {
		readonly DigestStream: new (
			algorithm: string,
		) => WritableStream<ArrayBufferView> & { readonly digest: Promise<ArrayBuffer> }
	}
}

const measuring = () => {
	const sink = new crypto.DigestStream("SHA-256")
	const writer = sink.getWriter()
	let size = 0
	let ended = false
	const through = new TransformStream<Uint8Array, Uint8Array>({
		transform: async (chunk, controller) => {
			size += chunk.byteLength
			await writer.write(chunk)
			controller.enqueue(chunk)
		},
		flush: () => {
			ended = true
			return writer.close()
		},
	})
	return {
		through,
		received: () => size,
		ended: () => ended,
		stored: async (): Promise<StoredBytes> => ({
			sha256: Hex.encode(new Uint8Array(await sink.digest)),
			size,
		}),
	}
}

const measure = (body: ReadableStream<Uint8Array>) =>
	Effect.tryPromise({
		try: async () => {
			const measured = measuring()
			await body.pipeThrough(measured.through).pipeTo(new WritableStream())
			return measured.stored()
		},
		catch: storeError,
	})

type PutOutcome = StoredBytes | "purged" | "stale" | { readonly received: number }

export interface FileObjectsShape {
	readonly put: (
		fileId: string,
		reservation: number,
		body: ReadableStream<Uint8Array>,
		size: number,
	) => Effect.Effect<PutOutcome, FileStoreError, RuntimeContext>
	readonly release: (
		fileId: string,
		reservation: number,
	) => Effect.Effect<void, FileStoreError, RuntimeContext>
	readonly purge: (fileId: string) => Effect.Effect<void, FileStoreError, RuntimeContext>
	readonly beginParts: (
		fileId: string,
		reservation: number,
		plan: PartUploadPlan,
	) => Effect.Effect<"begun" | "purged" | "stale", FileStoreError, RuntimeContext>
	readonly partUpload: (
		fileId: string,
	) => Effect.Effect<PartUpload | null, FileStoreError, RuntimeContext>
	readonly putPart: (
		fileId: string,
		part: number,
		body: ReadableStream<Uint8Array>,
	) => Effect.Effect<
		PartUpload | null | { readonly expected: number; readonly received: number },
		FileStoreError,
		RuntimeContext
	>
	readonly joinParts: (fileId: string) => Effect.Effect<PartsJoined, FileStoreError, RuntimeContext>
	/** Publishes that the file's lifetime ended. The Tenant Worker calls it: the publishers run here. */
	readonly announceExpired: (
		fileId: string,
		workspaceId: WorkspaceId,
		deletedAt: number,
	) => Effect.Effect<void>
}

export class FileExpiredDriver extends Context.Service<
	FileExpiredDriver,
	FileObjectsShape["announceExpired"]
>()("@checkfu/api/FileExpiredDriver") {}

const overWire = <A, R>(effect: Effect.Effect<A, FileStoreError, R>) =>
	Effect.mapError(effect, (error) => storeError(String(error.cause)))

export const FileObjectsLive = FileObjects.make(
	Effect.map(
		Effect.gen(function* () {
			const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
			const state = yield* Cloudflare.DurableObjectState
			const scope = yield* Effect.orDie(storageScope)
			const announceExpired = yield* FileExpiredDriver
			return { bucket, state, scope, announceExpired }
		}),
		({ state, bucket, scope, announceExpired }) => {
			const ownerOf = (fileId: string) =>
				makeByteOwner({
					marks: state.storage.get<OwnerMarks>(MARKS_KEY).pipe(
						Effect.mapBoth({
							onSuccess: (marks) => marks ?? initialOwnerMarks,
							onFailure: storeError,
						}),
					),
					saveMarks: (marks) =>
						state.storage.put(MARKS_KEY, marks).pipe(Effect.mapError(storeError)),
					removeAll: deleteUntilEmpty(
						bucket.list({ prefix: filePrefix(scope, fileId), limit: LIST_PAGE_SIZE }).pipe(
							Effect.mapBoth({
								onSuccess: (page) => page.objects.map((object) => object.key),
								onFailure: storeError,
							}),
						),
						(keys) => bucket.delete(keys).pipe(Effect.mapError(storeError)),
					),
				})
			const store = (key: string, body: ReadableStream<Uint8Array>, size: number) =>
				Effect.gen(function* () {
					if (size === 0) {
						const empty = yield* measure(body)
						if (empty.size !== 0) {
							return { received: empty.size }
						}
						yield* bucket.put(key, new Uint8Array(0)).pipe(Effect.mapError(storeError))
						return empty
					}
					const measured = measuring()
					const written = yield* Effect.exit(
						bucket.put(
							key,
							Stream.fromReadableStream({
								evaluate: () => body.pipeThrough(measured.through),
								onError: storeError,
							}),
							{ contentLength: size },
						),
					)
					const received = measured.received()
					if (received > size || (measured.ended() && received < size)) {
						yield* bucket.delete(key).pipe(Effect.mapError(storeError))
						return { received }
					}
					if (written._tag === "Failure") {
						return yield* storeError(Cause.squash(written.cause))
					}
					return yield* Effect.tryPromise({ try: measured.stored, catch: storeError })
				})
			const deleteParts = Effect.gen(function* () {
				const parts = yield* state.storage.list({ prefix: PART_PREFIX })
				yield* state.storage.delete([...parts.keys()])
			})
			const endUpload = Effect.andThen(state.storage.delete(UPLOAD_KEY), deleteParts)
			const abortUpload = (fileId: string, upload: StoredPartUpload) =>
				Effect.andThen(
					bucket.resumeMultipartUpload(fileContentKey(scope, fileId), upload.uploadId).pipe(
						Effect.flatMap((multipart) => multipart.abort()),
						Effect.ignore,
					),
					endUpload,
				)
			const anyUpload = state.storage.get<StoredPartUpload>(UPLOAD_KEY)
			const storedUpload = (fileId: string) =>
				Effect.gen(function* () {
					const upload = yield* anyUpload
					if (upload === undefined) {
						return undefined
					}
					const now = yield* Clock.currentTimeMillis
					if (uploadLapsed(upload.plan, now)) {
						yield* abortUpload(fileId, upload)
						return undefined
					}
					return upload
				})
			const storedParts = Effect.map(
				state.storage.list<StoredPart>({ prefix: PART_PREFIX }),
				(parts) => [...parts.values()].toSorted((a, b) => a.partNumber - b.partNumber),
			)
			const viewOf = (upload: StoredPartUpload, parts: ReadonlyArray<StoredPart>): PartUpload => ({
				...upload.plan,
				reservation: upload.reservation,
				...(upload.joined === undefined
					? { uploaded: parts.map(({ partNumber }) => partNumber) }
					: {
							uploaded: Array.from({ length: partCount(upload.plan) }, (_, index) => index + 1),
							joined: upload.joined,
						}),
			})
			return Effect.sync((): FileObjectsShape => {
				let owner: ReturnType<typeof ownerOf> | undefined
				const owning = (fileId: string) => (owner ??= ownerOf(fileId))

				return {
					announceExpired,
					put: (fileId, reservation, body, size) => {
						const key = fileContentKey(scope, fileId)
						const written: Effect.Effect<
							PutOutcome,
							FileStoreError | BytesPurged | ReservationStale,
							RuntimeContext
						> = owning(fileId).writeAlone(reservation, store(key, body, size))
						return overWire(
							written.pipe(
								Effect.catchTags({
									BytesPurged: () => Effect.succeed("purged" as const),
									ReservationStale: () => Effect.succeed("stale" as const),
								}),
							),
						)
					},
					release: (fileId, reservation) =>
						overWire(
							Effect.andThen(
								Effect.flatMap(anyUpload, (upload) =>
									upload?.reservation === reservation ? abortUpload(fileId, upload) : Effect.void,
								),
								owning(fileId).release(reservation),
							),
						),
					purge: (fileId) =>
						overWire(
							Effect.andThen(
								Effect.flatMap(anyUpload, (upload) =>
									upload === undefined ? Effect.void : abortUpload(fileId, upload),
								),
								owning(fileId).purge,
							),
						),
					beginParts: (fileId, reservation, plan) =>
						overWire(
							owning(fileId)
								.writeAlone(
									reservation,
									Effect.gen(function* () {
										const existing = yield* anyUpload
										if (existing?.reservation === reservation) {
											return "begun" as const
										}
										const key = fileContentKey(scope, fileId)
										if (existing !== undefined) {
											yield* abortUpload(fileId, existing)
										}
										const upload = yield* bucket
											.createMultipartUpload(key, {
												httpMetadata: { contentType: plan.content_type },
											})
											.pipe(Effect.mapError(storeError))
										yield* state.storage.put(UPLOAD_KEY, {
											plan,
											reservation,
											uploadId: upload.uploadId,
										} satisfies StoredPartUpload)
										return "begun" as const
									}),
								)
								.pipe(
									Effect.catchTags({
										BytesPurged: () => Effect.succeed("purged" as const),
										ReservationStale: () => Effect.succeed("stale" as const),
									}),
								),
						),
					partUpload: (fileId) =>
						Effect.gen(function* () {
							const upload = yield* storedUpload(fileId)
							return upload === undefined ? null : viewOf(upload, yield* storedParts)
						}),
					putPart: (fileId, part, body) =>
						overWire(
							Effect.gen(function* () {
								const upload = yield* storedUpload(fileId)
								if (upload === undefined || upload.joined !== undefined) {
									yield* Effect.promise(() => body.cancel().catch(() => undefined))
									return upload === undefined ? null : viewOf(upload, [])
								}
								const expected = partBytes(upload.plan, part)
								const read = yield* collectUpTo(body, expected)
								if (read.bytes === undefined || read.size !== expected) {
									return { expected, received: read.size }
								}
								const uploaded = yield* bucket
									.resumeMultipartUpload(fileContentKey(scope, fileId), upload.uploadId)
									.pipe(
										Effect.flatMap((multipart) => multipart.uploadPart(part, read.bytes)),
										Effect.mapError(storeError),
									)
								const current = yield* anyUpload
								if (current?.uploadId !== upload.uploadId) {
									return null
								}
								if (current.joined !== undefined) {
									return viewOf(current, [])
								}
								yield* state.storage.put(partKey(part), {
									partNumber: part,
									etag: uploaded.etag,
								} satisfies StoredPart)
								return viewOf(upload, yield* storedParts)
							}),
						),
					joinParts: (fileId) =>
						overWire(
							Effect.gen(function* () {
								// Read first: another call deletes the parts once the upload says it is joined.
								const parts = yield* storedParts
								const upload = yield* storedUpload(fileId)
								if (upload === undefined) {
									return { _tag: "Gone" as const }
								}
								if (upload.joined !== undefined) {
									return {
										_tag: "Joined" as const,
										bytes: upload.joined,
										upload: viewOf(upload, []),
									}
								}
								const have = new Set(parts.map(({ partNumber }) => partNumber))
								const missing = Array.from(
									{ length: partCount(upload.plan) },
									(_, index) => index + 1,
								).filter((part) => !have.has(part))
								if (missing.length > 0) {
									return { _tag: "Missing" as const, parts: missing }
								}
								const key = fileContentKey(scope, fileId)
								// Alone, so a purge or release removes the object after it is made, never before.
								const { completed, object } = yield* owning(fileId).writeAlone(
									upload.reservation,
									Effect.all({
										completed: Effect.exit(
											bucket
												.resumeMultipartUpload(key, upload.uploadId)
												.pipe(Effect.flatMap((multipart) => multipart.complete([...parts]))),
										),
										// R2 completes an upload once, so a call after a cut finds the object it made.
										object: bucket.get(key).pipe(Effect.mapError(storeError)),
									}),
								)
								if (object === null || object.size !== upload.plan.size) {
									return yield* storeError(
										completed._tag === "Failure"
											? Cause.squash(completed.cause)
											: new Error(`The joined file ${fileId} was not found.`),
									)
								}
								const bytes = yield* measure(Stream.toReadableStream(object.body))
								const joined = { ...upload, joined: bytes } satisfies StoredPartUpload
								if ((yield* anyUpload)?.uploadId !== upload.uploadId) {
									return { _tag: "Gone" as const }
								}
								yield* state.storage.put(UPLOAD_KEY, joined)
								yield* deleteParts
								return { _tag: "Joined" as const, bytes, upload: viewOf(joined, []) }
							}).pipe(
								Effect.catchTags({
									BytesPurged: () => Effect.succeed({ _tag: "Gone" as const }),
									ReservationStale: () => Effect.succeed({ _tag: "Gone" as const }),
								}),
							),
						),
				}
			})
		},
	),
)

export const FileStoreR2 = Layer.effect(
	FileStore,
	Effect.gen(function* () {
		const bucket = yield* Cloudflare.R2.ReadBucket(yield* ArtifactBucket)
		const placed = yield* placement
		const scope = storageScopeOf(placed)
		const owners = placedStub(yield* FileObjects, placed)
		const runtime = yield* Cloudflare.Worker
		const call = <A, E>(effect: () => Effect.Effect<A, E, RuntimeContext>) =>
			Effect.suspend(effect).pipe(
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.fail(storeError(Cause.squash(cause))),
				),
				Effect.provideService(RuntimeContext, runtime),
			)
		return {
			put: (fileId, reservation, body, size) =>
				Stream.toReadableStreamEffect(body).pipe(
					Effect.flatMap((readable) =>
						call(() => owners(fileId).put(fileId, reservation, readable, size)),
					),
					Effect.flatMap(
						(
							outcome,
						): Effect.Effect<StoredBytes, FileSizeMismatch | BytesPurged | ReservationStale> =>
							outcome === "purged"
								? Effect.fail(new BytesPurged())
								: outcome === "stale"
									? Effect.fail(new ReservationStale({ reservation }))
									: "received" in outcome
										? Effect.fail(
												new FileSizeMismatch({ declared: size, received: outcome.received }),
											)
										: Effect.succeed(outcome),
					),
				),
			measure: (body) => Effect.flatMap(Stream.toReadableStreamEffect(body), measure),
			content: fileContent(scope, bucket, runtime),
			read: fileRange(scope, bucket, runtime),
			purge: (fileId) => call(() => owners(fileId).purge(fileId)),
			beginParts: (fileId, reservation, plan) =>
				call(() => owners(fileId).beginParts(fileId, reservation, plan)).pipe(
					Effect.flatMap((outcome): Effect.Effect<void, BytesPurged | ReservationStale> =>
						outcome === "purged"
							? Effect.fail(new BytesPurged())
							: outcome === "stale"
								? Effect.fail(new ReservationStale({ reservation }))
								: Effect.void,
					),
				),
			partUpload: (fileId) => call(() => owners(fileId).partUpload(fileId)),
			putPart: (fileId, part, body) =>
				Stream.toReadableStreamEffect(body).pipe(
					Effect.flatMap((readable) => call(() => owners(fileId).putPart(fileId, part, readable))),
					Effect.filterOrFail(
						(outcome): outcome is PartUpload | null => outcome === null || !("expected" in outcome),
						(outcome) =>
							new FileSizeMismatch(
								outcome !== null && "expected" in outcome
									? { declared: outcome.expected, received: outcome.received }
									: { declared: 0, received: 0 },
							),
					),
				),
			joinParts: (fileId) => call(() => owners(fileId).joinParts(fileId)),
			release: (fileId, reservation) => call(() => owners(fileId).release(fileId, reservation)),
		}
	}),
)
