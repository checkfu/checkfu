import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2"
import { initialOwnerMarks } from "@checkfu/domain/Bytes"
import type { OwnerMarks } from "@checkfu/domain/Bytes"
import { FileId } from "@checkfu/domain/File"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import { buildArtifactVersion } from "../../src/Artifacts/ArtifactFiles.ts"
import { makeArtifactOwner } from "../../src/Artifacts/ArtifactOwnership.ts"
import type { ArtifactBucketWriter } from "../../src/Artifacts/ArtifactOwnership.ts"
import {
	ArtifactStoreError,
	artifactPrefix,
	deleteUntilEmpty,
} from "../../src/Artifacts/ArtifactStore.ts"
import { retainInWorkerContext } from "../../src/CloudflareWaitUntil.ts"
import { makeByteOwner } from "../../src/Files/ByteOwner.ts"
import { FileCleanup } from "../../src/Files/FileBytesLive.ts"
import {
	FileSizeMismatch,
	FileStore,
	FileStoreError,
	fileContentKey,
	filePrefix,
} from "../../src/Files/FileStore.ts"
import type { FileStoreService } from "../../src/Files/FileStore.ts"
import { makeStoreFile } from "../../src/Files/StoreFile.ts"
import { ResourceEventsNoop } from "../../src/ResourceEvents.ts"
import { TenantClient } from "../../src/Tenant/TenantClient.ts"
import type { TenantClientService, TenantStub } from "../../src/Tenant/TenantClient.ts"
import type { TenantFileRecord } from "../../src/Tenant/TenantStore.ts"

const encoder = new TextEncoder()
const onlyIf = { etagDoesNotMatch: "*" }
const freshKey = () => `fixture-stage/${crypto.randomUUID()}`

export const qualifyConditionalPut = (bucket: ReadWriteBucketClient) =>
	Effect.gen(function* () {
		const key = freshKey()
		const invalid = freshKey()
		const sha256 = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new Uint8Array()))
		const options = { onlyIf, sha256, httpMetadata: { contentType: "application/octet-stream" } }
		const attempts = yield* Effect.all(
			[bucket.put<never>(key, "", options), bucket.put<never>(key, "", options)],
			{ concurrency: 2 },
		)
		const refused = yield* bucket.put(key, "replacement", {
			onlyIf,
			httpMetadata: { contentType: "text/plain" },
		})
		const stored = yield* bucket.get(key)
		const checksum = stored?.checksums.sha256
		const invalidChecksumFailed = yield* bucket
			.put(invalid, "different bytes", options)
			.pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => "accepted" }))
		const invalidChecksumStored = (yield* bucket.head(invalid)) !== null
		const result = {
			created: attempts.filter((result) => result !== null).length,
			refused: attempts.filter((result) => result === null).length,
			duplicateRefused: refused === null,
			originalContent: stored === null ? null : yield* stored.text(),
			contentType: stored?.httpMetadata?.contentType,
			originalChecksum:
				checksum?.byteLength === sha256.byteLength &&
				new Uint8Array(checksum).every((byte, index) => byte === new Uint8Array(sha256)[index]),
			invalidChecksumFailed,
			invalidChecksumStored,
		}
		yield* bucket.delete([key, invalid])
		return result
	})

export const measureStaging = (
	bucket: ReadWriteBucketClient,
	files: number,
	distribution: "cold" | "mixed" | "warm",
	strategy: "head" | "conditional",
) =>
	Effect.gen(function* () {
		const prefix = freshKey()
		const entries = Array.from({ length: files }, (_, index) => ({
			path: `file-${index}.txt`,
			body: encoder.encode(String(index).padEnd(1024, "x")),
		}))
		const manifest = encoder.encode(JSON.stringify(entries.map(({ path }) => ({ path }))))
		const keys = [...entries, { path: "_manifest", body: manifest }].map(({ path, body }) => ({
			key: `${prefix}/${path}`,
			body,
		}))
		for (const [index, { key, body }] of keys.entries()) {
			if (
				distribution === "warm" ||
				(distribution === "mixed" && index % 2 === 0 && index < files)
			) {
				yield* bucket.put(key, body)
			}
		}
		let heads = 0
		let puts = 0
		let submitted = 0
		let created = 0
		const start = performance.now()
		for (const { key, body } of keys) {
			if (strategy === "head") {
				heads++
				if ((yield* bucket.head(key)) !== null) {
					continue
				}
			}
			puts++
			submitted += body.byteLength
			const result =
				strategy === "head"
					? yield* bucket.put(key, body)
					: yield* bucket.put(key, body, { onlyIf })
			if (result !== null) {
				created++
			}
		}
		const elapsedMs = performance.now() - start
		yield* bucket.delete(keys.map(({ key }) => key))
		return { files, distribution, strategy, heads, puts, submitted, created, elapsedMs }
	})

const artifactStoreError = (cause: unknown) => new ArtifactStoreError({ cause })
const fileStoreError = (cause: unknown) => new FileStoreError({ cause })
const freshFileId = () =>
	FileId.make(`file_${SecureRandom.uuidV4Unsafe().replaceAll("-", "").slice(0, 24)}`)

const listKeys = (bucket: ReadWriteBucketClient, prefix: string) =>
	bucket.list({ prefix, limit: 1000 }).pipe(
		Effect.mapBoth({
			onSuccess: (page) => page.objects.map((object) => object.key),
			onFailure: artifactStoreError,
		}),
	)

export const verifyArtifactOwnershipInWorkerd = (bucket: ReadWriteBucketClient) =>
	Effect.gen(function* () {
		const scope = `workerd-owner-${SecureRandom.uuidV4Unsafe()}`
		const digest = yield* Digest.Digest
		let inFlight = 0
		let maxInFlight = 0
		const trackR2 = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
			Effect.acquireUseRelease(
				Effect.sync(() => {
					inFlight += 1
					if (inFlight > maxInFlight) {
						maxInFlight = inFlight
					}
				}),
				() => Effect.andThen(Effect.sleep("10 millis"), effect),
				() =>
					Effect.sync(() => {
						inFlight -= 1
					}),
			)
		const writer: ArtifactBucketWriter<RuntimeContext> = {
			put: (key, body, options) =>
				trackR2(
					bucket
						.put(key, body, {
							...(options?.contentType === undefined
								? {}
								: { httpMetadata: { contentType: options.contentType } }),
							...(options?.sha256 === undefined ? {} : { sha256: options.sha256 }),
						})
						.pipe(Effect.asVoid, Effect.mapError(artifactStoreError)),
				),
			has: (key) =>
				trackR2(
					bucket.head(key).pipe(
						Effect.mapBoth({
							onSuccess: (object) => object !== null,
							onFailure: artifactStoreError,
						}),
					),
				),
			delete: (keys) => trackR2(bucket.delete([...keys]).pipe(Effect.mapError(artifactStoreError))),
			list: (prefix) => trackR2(listKeys(bucket, prefix)),
			putStream: (key, body, size, sha256) =>
				trackR2(
					bucket
						.put(
							key,
							Stream.fromReadableStream({ evaluate: () => body, onError: artifactStoreError }),
							{
								sha256,
								contentLength: size,
							},
						)
						.pipe(Effect.as("stored" as const), Effect.mapError(artifactStoreError)),
				),
			verifyStream: () => Effect.succeed("stored" as const),
		}

		const concurrencyId = `art_conc_${SecureRandom.uuidV4Unsafe().slice(0, 12)}`
		let concMarks: OwnerMarks = initialOwnerMarks
		const concOwner = makeArtifactOwner({
			scope,
			bucket: writer,
			marks: Effect.sync(() => concMarks),
			saveMarks: (next) =>
				Effect.sync(() => {
					concMarks = next
				}),
		})
		const built8 = yield* Effect.orDie(
			buildArtifactVersion(
				digest,
				Array.from({ length: 8 }, (_, index) => ({
					path: `staged-${index}.txt`,
					content: `staged-body-${index}`,
				})),
			),
		)
		const uploadBlobs = yield* Effect.forEach(
			Array.from({ length: 20 }, (_, index) => encoder.encode(`blob-body-${index}`)),
			(bytes) =>
				Effect.map(digest.digestHex(Digest.sha256, bytes), (sha256) => ({
					bytes,
					sha256,
				})),
		)
		yield* Effect.all(
			[
				concOwner.stage(concurrencyId, built8, 1),
				...uploadBlobs.map(({ bytes, sha256 }) =>
					concOwner.putBlob(
						concurrencyId,
						sha256,
						new Blob([bytes]).stream(),
						bytes.byteLength,
						null,
					),
				),
			],
			{ concurrency: "unbounded" },
		)
		const storedCount = (yield* listKeys(bucket, artifactPrefix(scope, concurrencyId))).length
		yield* concOwner.purge(concurrencyId)
		const afterPurgeCount = (yield* listKeys(bucket, artifactPrefix(scope, concurrencyId))).length

		const abortedId = `art_abort_${SecureRandom.uuidV4Unsafe().slice(0, 12)}`
		let abortMarks: OwnerMarks = initialOwnerMarks
		const abortOwner = makeArtifactOwner({
			scope,
			bucket: writer,
			marks: Effect.sync(() => abortMarks),
			saveMarks: (next) =>
				Effect.sync(() => {
					abortMarks = next
				}),
		})
		const built2 = yield* Effect.orDie(
			buildArtifactVersion(digest, [
				{ path: "a.txt", content: "alpha" },
				{ path: "b.txt", content: "beta" },
			]),
		)
		yield* abortOwner.stage(abortedId, built2, 1)
		const stagedBeforeRelease = (yield* listKeys(bucket, artifactPrefix(scope, abortedId))).length
		yield* abortOwner.release(abortedId, 1)
		const stagedAfterRelease = (yield* listKeys(bucket, artifactPrefix(scope, abortedId))).length
		const staleStageExit = yield* Effect.exit(abortOwner.stage(abortedId, built2, 1))
		const [firstUpload] = uploadBlobs
		const staleBlobRejected =
			firstUpload !== undefined &&
			Exit.isFailure(
				yield* Effect.exit(
					abortOwner.putBlob(
						abortedId,
						firstUpload.sha256,
						new Blob([firstUpload.bytes]).stream(),
						firstUpload.bytes.byteLength,
						1,
					),
				),
			)
		const afterStaleCount = (yield* listKeys(bucket, artifactPrefix(scope, abortedId))).length

		return {
			maxInFlight,
			storedCount,
			afterPurgeCount,
			stagedBeforeRelease,
			stagedAfterRelease,
			staleStageRejected: Exit.isFailure(staleStageExit),
			staleBlobRejected,
			afterStaleCount,
		}
	}).pipe(Effect.provide(Digest.layerWebCrypto))

export type ArtifactOwnershipWorkerdSample = Effect.Success<
	ReturnType<typeof verifyArtifactOwnershipInWorkerd>
>

const collectChunks = (body: Stream.Stream<Uint8Array, FileStoreError>) =>
	Effect.map(Stream.runCollect(body), (chunks) => {
		const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
		let offset = 0
		for (const chunk of chunks) {
			out.set(chunk, offset)
			offset += chunk.byteLength
		}
		return out
	})

export const verifyStoreFileAndPurgeInWorkerd = (bucket: ReadWriteBucketClient) =>
	Effect.gen(function* () {
		const runtime = yield* RuntimeContext
		const digest = yield* Digest.Digest
		const scope = `workerd-file-${SecureRandom.uuidV4Unsafe()}`
		const records = new Map<string, TenantFileRecord>()
		const marks = new Map<string, OwnerMarks>()
		const owners = new Map<string, ReturnType<typeof makeByteOwner<FileStoreError, never>>>()
		const expiredCalls: Array<readonly [string, number]> = []
		const releasedCalls: Array<readonly [string, number]> = []
		let purgeFailuresRemaining = 0
		let purgeAttempts = 0

		const runR2 = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) =>
			effect.pipe(Effect.mapError(fileStoreError), Effect.provideService(RuntimeContext, runtime))

		const ownerOf = (fileId: string) => {
			let existing = owners.get(fileId)
			if (existing === undefined) {
				existing = makeByteOwner({
					marks: Effect.sync(() => marks.get(fileId) ?? initialOwnerMarks),
					saveMarks: (next) =>
						Effect.sync(() => {
							marks.set(fileId, next)
						}),
					removeAll: deleteUntilEmpty(
						runR2(
							bucket
								.list({ prefix: filePrefix(scope, fileId), limit: 1000 })
								.pipe(Effect.map((page) => page.objects.map((object) => object.key))),
						),
						(keys) => runR2(bucket.delete(keys)),
					),
				})
				owners.set(fileId, existing)
			}
			return existing
		}

		const fileStore: FileStoreService = {
			beginParts: () => Effect.die(new Error("Uploads in parts are not measured here.")),
			partUpload: () => Effect.succeed(null),
			putPart: () => Effect.succeed(null),
			joinParts: () => Effect.succeed({ _tag: "Gone" }),
			put: (fileId, reservation, body, size) =>
				ownerOf(fileId).writeAlone(
					reservation,
					Effect.gen(function* () {
						const bytes = yield* collectChunks(body)
						const sha256 = yield* digest.digestHex(Digest.sha256, bytes)
						if (bytes.byteLength !== size) {
							return yield* new FileSizeMismatch({ declared: size, received: bytes.byteLength })
						}
						yield* runR2(bucket.put(fileContentKey(scope, fileId), bytes))
						return { sha256, size: bytes.byteLength }
					}),
				),
			measure: (body) =>
				Effect.gen(function* () {
					const bytes = yield* collectChunks(body)
					const sha256 = yield* digest.digestHex(Digest.sha256, bytes)
					return { sha256, size: bytes.byteLength }
				}),
			content: () => Effect.succeed(null),
			read: () => Effect.succeed(null),
			release: (fileId, reservation) =>
				Effect.tap(ownerOf(fileId).release(reservation), () =>
					Effect.sync(() => {
						releasedCalls.push([fileId, reservation])
					}),
				),
			purge: (fileId) =>
				Effect.suspend(() => {
					purgeAttempts += 1
					if (purgeFailuresRemaining > 0) {
						purgeFailuresRemaining -= 1
						return Effect.fail(fileStoreError("transient purge error"))
					}
					return ownerOf(fileId).purge
				}),
		}

		const stub = new Proxy({} as TenantStub, {
			get: (_target, prop) => {
				if (prop === "getFile") {
					return (id: string) => Effect.sync(() => records.get(id) ?? null)
				}
				if (prop === "reserveFile") {
					return (input: { readonly id: string; readonly workspace_id: string }) =>
						Effect.sync(() => {
							const existing = records.get(input.id)
							if (existing !== undefined && existing.status !== "") {
								return { status: "already_exists" as const, file: existing }
							}
							const next = (existing?.reservations ?? 0) + 1
							records.set(input.id, {
								id: input.id,
								workspace_id: input.workspace_id,
								status: "",
								filename: "",
								content_type: "",
								size: 0,
								sha256: "",
								origin_session_id: "",
								origin_turn: 0,
								origin_path: "",
								reservations: next,
								open_reservation: next,
								created_at: 1,
								updated_at: 1,
								expires_in_seconds: 0,
								expires_at: null,
								internal: false,
							})
							return { status: "reserved" as const, reservation: next }
						})
				}
				if (prop === "expireFileReservation") {
					return (id: string, reservation: number) =>
						Effect.sync(() => {
							expiredCalls.push([id, reservation])
							const existing = records.get(id)
							if (
								existing === undefined ||
								existing.status !== "" ||
								existing.open_reservation !== reservation
							) {
								return false
							}
							records.set(id, { ...existing, open_reservation: 0 })
							return true
						})
				}
				if (prop === "createFile") {
					return (input: {
						readonly id: string
						readonly workspace_id: string
						readonly reservation: number
						readonly filename: string
						readonly content_type: string
						readonly size: number
						readonly sha256: string
						readonly origin_session_id: string
						readonly origin_turn: number
						readonly origin_path: string
						readonly expires_in_seconds: number
						readonly internal: boolean
					}) =>
						Effect.sync(() => {
							const existing = records.get(input.id)
							if (existing !== undefined && existing.status !== "") {
								return { status: "already_exists" as const, file: existing }
							}
							if (existing === undefined || existing.open_reservation !== input.reservation) {
								return { status: "reservation_lapsed" as const }
							}
							const file: TenantFileRecord = {
								...existing,
								status: "ready",
								filename: input.filename,
								content_type: input.content_type,
								size: input.size,
								sha256: input.sha256,
								origin_session_id: input.origin_session_id,
								origin_turn: input.origin_turn,
								origin_path: input.origin_path,
								open_reservation: 0,
								expires_in_seconds: input.expires_in_seconds,
								internal: input.internal,
							}
							records.set(input.id, file)
							return { status: "created" as const, file }
						})
				}
				if (prop === "registerFileDirectory" || prop === "recordListingRows") {
					return () => Effect.void
				}
				return () => Effect.die(new Error(`Unexpected TenantStub.${String(prop)}`))
			},
		})
		const tenantClient: TenantClientService = {
			...({} as TenantClientService),
			forTenant: () => stub,
			directory: stub,
		}

		const storeFile = yield* makeStoreFile.pipe(
			Effect.provideService(FileStore, fileStore),
			Effect.provideService(TenantClient, tenantClient),
			Effect.provide(ResourceEventsNoop),
		)

		const payload = encoder.encode("workerd-file-bytes")
		const makeFile = (id: FileId, size = payload.byteLength) => ({
			id,
			workspace_id: DEFAULT_WORKSPACE_ID,
			filename: "test.bin",
			content_type: "application/octet-stream",
			origin: null,
			body: Stream.make(payload),
			size,
		})
		const hasInR2 = (id: string) =>
			Effect.map(runR2(bucket.head(fileContentKey(scope, id))), (obj) => obj !== null)

		const beforeId = freshFileId()
		const beforeExit = yield* Effect.exit(
			storeFile(makeFile(beforeId), { beforeCommit: Effect.fail("aborted" as const) }),
		)
		const beforeInR2 = yield* hasInR2(beforeId)

		const verifyId = freshFileId()
		const verifyExit = yield* Effect.exit(
			storeFile(makeFile(verifyId), { verify: () => Effect.fail("invalid" as const) }),
		)
		const verifyInR2 = yield* hasInR2(verifyId)

		const mismatchId = freshFileId()
		const mismatchOutcome = yield* storeFile(makeFile(mismatchId, payload.byteLength + 1))
		const mismatchInR2 = yield* hasInR2(mismatchId)

		const purgeId = freshFileId()
		const storedOutcome = yield* storeFile(makeFile(purgeId))
		const storedInR2BeforePurge = yield* hasInR2(purgeId)

		purgeFailuresRemaining = 2
		const retryFiber = yield* Effect.forkDetach(
			FileCleanup.purge(fileStore, purgeId).pipe(
				Effect.retry(
					Schedule.recurs(20).pipe(Schedule.addDelay(() => Effect.succeed("10 millis" as const))),
				),
				Effect.ignore,
			),
		)
		yield* retainInWorkerContext(Fiber.await(retryFiber).pipe(Effect.asVoid))
		yield* Fiber.await(retryFiber)
		const storedInR2AfterPurge = yield* hasInR2(purgeId)

		return {
			beforeFailed: Exit.isFailure(beforeExit),
			beforeInR2,
			beforeOpen: records.get(beforeId)?.open_reservation ?? -1,
			beforeExpired: expiredCalls.some(([id, r]) => id === beforeId && r === 1),
			beforeReleased: releasedCalls.some(([id, r]) => id === beforeId && r === 1),
			verifyFailed: Exit.isFailure(verifyExit),
			verifyInR2,
			verifyOpen: records.get(verifyId)?.open_reservation ?? -1,
			mismatchTag: mismatchOutcome._tag,
			mismatchInR2,
			mismatchOpen: records.get(mismatchId)?.open_reservation ?? -1,
			storedTag: storedOutcome._tag,
			storedInR2BeforePurge,
			purgeAttempts,
			storedInR2AfterPurge,
		}
	}).pipe(Effect.provide(Digest.layerWebCrypto))

export type StoreFileAndPurgeWorkerdSample = Effect.Success<
	ReturnType<typeof verifyStoreFileAndPurgeInWorkerd>
>
