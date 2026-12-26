import * as Cloudflare from "@alchemy.run/cloudflare"
import { ArtifactId } from "@checkfu/domain/Artifact"
import { MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES } from "@checkfu/sdk/Limits"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Stream from "effect/Stream"
import type { ArtifactManifest } from "../../src/Artifacts/ArtifactFiles.ts"
import {
	ArtifactStore,
	ArtifactStoreError,
	artifactBlobKey,
	artifactManifestKey,
	artifactReads,
} from "../../src/Artifacts/ArtifactStore.ts"
import type {
	ArtifactReaderService,
	ArtifactStoreService,
} from "../../src/Artifacts/ArtifactStore.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { FileStore } from "../../src/Files/FileStore.ts"
import type { FileStoreService } from "../../src/Files/FileStore.ts"
import { SessionClient } from "../../src/Session/SessionClient.ts"
import type { SessionClientService, SessionStub } from "../../src/Session/SessionClient.ts"
import type { SessionDetailsRecord } from "../../src/Session/SessionRuntimeStore.ts"
import { SessionArtifactAccess } from "../../src/SessionArtifactAccess.ts"
import { TenantClient } from "../../src/Tenant/TenantClient.ts"
import type { TenantClientService } from "../../src/Tenant/TenantClient.ts"
import type { TenantArtifactRecord } from "../../src/Tenant/TenantResourceStore.ts"
import { makeArtifactMount } from "../../src/Workspace/ArtifactMount.ts"
import {
	measureStaging,
	qualifyConditionalPut,
	verifyArtifactOwnershipInWorkerd,
	verifyStoreFileAndPurgeInWorkerd,
} from "./ArtifactStagingMeasurement.ts"
import type { WorkerFixture } from "./WorkerFixture.ts"

const mountReadChunkBytes = 256 * 1024
const smallFileBytes = 32 * 1024
const mountFixtureArtifactId = ArtifactId.make("art_mount_measurement")
const mountPath = "/mnt/artifacts/fixture"
const filePath = "z-data.bin"
const mountFixturePinHash = "a".repeat(64)
const mountFixtureBlobHash = "b".repeat(64)
const headHash = "c".repeat(64)
const pattern = Uint8Array.from({ length: mountReadChunkBytes + 251 }, (_, index) => index % 251)

type ReadMode =
	| "full"
	| "random"
	| "edge"
	| "eof"
	| "cancel"
	| "revoke"
	| "cancelInFlight"
	| "revokeInFlight"

const mountFixtureBytes = (offset: number, length: number) => {
	const start = offset % 251
	return pattern.slice(start, start + length)
}

const mountFixtureManifest = (size: number, manifestFiles: number): ArtifactManifest => ({
	files: [
		...Array.from({ length: manifestFiles - 1 }, (_, index) => ({
			path: `a-metadata-${index}.bin`,
			sha256: "d".repeat(64),
			size: 1,
			content_type: "application/octet-stream",
		})),
		{
			path: filePath,
			size,
			sha256: mountFixtureBlobHash,
			content_type: "application/octet-stream",
		},
	],
})

const mountReadCases: ReadonlyArray<readonly [ReadMode, number, number]> = [
	["full", smallFileBytes, 1],
	["full", smallFileBytes, MAX_ARTIFACT_FILES],
	["full", MAX_ARTIFACT_FILE_BYTES, 1],
	["full", MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES],
	["random", MAX_ARTIFACT_FILE_BYTES, 1],
	["random", MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES],
	["cancel", MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES],
	["revoke", MAX_ARTIFACT_FILE_BYTES, MAX_ARTIFACT_FILES],
]

type Reader = Pick<ArtifactReaderService, "getManifest" | "getBlob">

const holdNextRange = () => ({
	started: Promise.withResolvers<void>(),
	release: Promise.withResolvers<void>(),
})

const newReadCounts = () => ({
	mountLists: 0,
	fileLists: 0,
	pinReads: 0,
	artifactStateReads: 0,
	manifestLoads: 0,
	blobReads: 0,
	requestedBytes: 0,
	returnedBytes: 0,
	consumedBytes: 0,
	peakBufferedBytes: 0,
})

const unusedService = (name: string): never => {
	throw new Error(`Unexpected ${name} call in ArtifactMountFixture.`)
}

const baseDetails: SessionDetailsRecord = {
	title: null,
	metadata_json: "{}",
	overrides_json: "{}",
	resources_json: "[]",
	system_context_json: "{}",
	runtime_json: null,
	archived: false,
	archived_at: null,
	deleted: false,
	initial_messages_remaining: 0,
	model_spend_limit_json: null,
	open_model_request_id: null,
	model_requests_started: 0,
	awaiting_ids_json: "[]",
	asked_calls: 0,
	interrupted: false,
}

const pinnedResourcesJson = JSON.stringify([
	{
		id: "sesrsc_mount_measurement",
		type: "artifact",
		artifact_id: mountFixtureArtifactId,
		version: 1,
		manifest: mountFixturePinHash,
		name: "Fixture",
		mount_path: mountPath,
	},
])

const activeArtifactRecord: TenantArtifactRecord = {
	id: mountFixtureArtifactId,
	workspace_id: "default",
	status: "active",
	version: 2,
	name: "Fixture",
	manifest: headHash,
	capabilities: "[]",
	made_from: "{}",
	creation_request: "",
	version_request: "",
	file_count: 1,
	total_bytes: 0,
	reservations: 1,
	open_reservation: 0,
	publication_token: "",
	pinned_version: 0,
	published_at: 0,
	public_access: "",
	public_grant: "",
	publication_visibility: "workspace",
	created_at: 0,
	updated_at: 0,
}

const mountReadFixture = (size: number, manifestFiles: number, backing: Reader) =>
	Effect.gen(function* () {
		const sessionId = "sess_mount_measurement"
		const manifest = mountFixtureManifest(size, manifestFiles)
		let granted = true
		let counts = newReadCounts()
		let requested: Array<readonly [number, number]> = []
		let nextRange: ReturnType<typeof holdNextRange> | undefined
		let pending: Promise<Uint8Array | null> | undefined

		const sessionStub = new Proxy({} as SessionStub, {
			get: (_target, prop) => {
				if (prop === "getDetails") {
					return () =>
						Effect.sync(() => {
							counts.pinReads++
							return {
								...baseDetails,
								resources_json: granted ? pinnedResourcesJson : "[]",
							}
						})
				}
				return () => unusedService(`SessionStub.${String(prop)}`)
			},
		})
		const sessionClient: SessionClientService = {
			forSession: () => sessionStub,
		}
		const tenantClient = new Proxy({} as TenantClientService, {
			get: (_target, prop) => {
				if (prop === "getArtifactById") {
					return () =>
						Effect.sync(() => {
							counts.artifactStateReads++
							return activeArtifactRecord
						})
				}
				return () => unusedService(`TenantClient.${String(prop)}`)
			},
		})
		const fileStore = new Proxy({} as FileStoreService, {
			get: (_target, prop) => () => unusedService(`FileStore.${String(prop)}`),
		})
		const getManifest: ArtifactStoreService["getManifest"] = (id, key) =>
			Effect.suspend(() => {
				counts.manifestLoads++
				if (id !== mountFixtureArtifactId || key !== mountFixturePinHash) {
					return Effect.die(new Error("The lookup used a manifest other than the mounted version."))
				}
				return backing.getManifest(id, key).pipe(Effect.map((found) => found ?? manifest))
			})
		const getBlob: ArtifactStoreService["getBlob"] = (id, key, range) =>
			Effect.gen(function* () {
				counts.blobReads++
				if (
					id !== mountFixtureArtifactId ||
					key !== mountFixtureBlobHash ||
					range === undefined ||
					range.length > mountReadChunkBytes
				) {
					return yield* Effect.die(
						new Error("The blob read did not use a bounded range from the mounted version."),
					)
				}
				const held = range.offset === mountReadChunkBytes ? nextRange : undefined
				if (held !== undefined) {
					held.started.resolve()
					yield* Effect.promise(() => held.release.promise)
				}
				return yield* backing.getBlob(id, key, range)
			})
		const artifactStore = new Proxy({} as ArtifactStoreService, {
			get: (_target, prop) => {
				if (prop === "getManifest") {
					return getManifest
				}
				if (prop === "getBlob") {
					return getBlob
				}
				return () => unusedService(`ArtifactStore.${String(prop)}`)
			},
		})

		const access = yield* SessionArtifactAccess.pipe(
			Effect.provideService(SessionClient, sessionClient),
			Effect.provideService(TenantClient, tenantClient),
			Effect.provideService(ArtifactStore, artifactStore),
			Effect.provideService(FileStore, fileStore),
		)

		const run = Effect.runPromiseWith(yield* Effect.context<never>())
		const mount = makeArtifactMount(
			"/mnt/artifacts",
			{
				mounts: () => {
					counts.mountLists++
					return run(access.artifactMounts(sessionId))
				},
				files: (root, subtree) => {
					counts.fileLists++
					return run(access.artifactFiles(sessionId, root, subtree))
				},
				read: (root, path, offset, length) => {
					requested.push([offset, length])
					counts.requestedBytes += length
					const result = run(access.artifactRead(sessionId, root, path, offset, length))
					pending = result.then((bytes) => {
						counts.returnedBytes += bytes?.byteLength ?? 0
						counts.peakBufferedBytes = Math.max(
							counts.peakBufferedBytes,
							counts.returnedBytes - counts.consumedBytes,
						)
						return bytes
					})
					return pending
				},
			},
			100_000,
		)

		return {
			read: async (mode: ReadMode) => {
				granted = true
				counts = newReadCounts()
				requested = []
				const held =
					mode === "cancelInFlight" || mode === "revokeInFlight" ? holdNextRange() : undefined
				nextRange = held
				const range =
					mode === "random"
						? { offset: Math.floor(size / 2) + 17, length: 4096 }
						: mode === "edge"
							? { offset: mountReadChunkBytes - 8, length: mountReadChunkBytes + 24 }
							: mode === "eof"
								? { offset: size }
								: undefined
				const openedAt = performance.now()
				const opened = await mount.readFile(
					`fixture/${filePath}`,
					range === undefined ? undefined : { range },
				)
				if (opened === null) {
					throw new Error("The fixture file was not mounted.")
				}
				const reader = opened.body.getReader()
				let firstByteMs: number | null = null
				let offset = opened.offset
				let revoked = false
				try {
					for (;;) {
						const next = await reader.read()
						if (next.done) {
							break
						}
						firstByteMs ??= performance.now() - openedAt
						const length = next.value.byteLength
						if (
							next.value[0] !== offset % 251 ||
							next.value[length - 1] !== (offset + length - 1) % 251
						) {
							throw new Error("The returned chunk did not match its requested offset.")
						}
						counts.consumedBytes += length
						offset += length
						if (held !== undefined && offset === mountReadChunkBytes) {
							await held.started.promise
							if (mode === "cancelInFlight") {
								await reader.cancel()
								if (!(await reader.read()).done) {
									throw new Error("A cancelled reader delivered data from the in-flight range.")
								}
							} else {
								granted = false
							}
							held.release.resolve()
						}
						if (mode === "cancelInFlight") {
							break
						}
						if (mode === "cancel") {
							await reader.cancel()
							break
						}
						if (mode === "revoke") {
							granted = false
						}
					}
				} catch (error) {
					if (
						(mode !== "revoke" && mode !== "revokeInFlight") ||
						!(error instanceof Error) ||
						!("code" in error) ||
						error.code !== "EIO"
					) {
						await reader.cancel().catch(() => undefined)
						throw error
					}
					revoked = true
				} finally {
					held?.release.resolve()
					reader.releaseLock()
				}
				const totalMs = performance.now() - openedAt
				await pending
				pending = undefined
				return { mode, size, manifestFiles, firstByteMs, totalMs, requested, revoked, ...counts }
			},
		}
	})

const measureMountReads = ([mode, size, files]: (typeof mountReadCases)[number], backing: Reader) =>
	Effect.gen(function* () {
		const samples = []
		for (let repetition = 1; repetition <= 5; repetition++) {
			const fixture = yield* mountReadFixture(size, files, backing)
			for (const cache of ["cold", "warm"] as const) {
				const { requested, ...sample } = yield* Effect.promise(() => fixture.read(mode))
				samples.push({
					...sample,
					cache,
					repetition,
					rangeReads: requested.length,
					firstByteMs: sample.firstByteMs === null ? null : Number(sample.firstByteMs.toFixed(3)),
					totalMs: Number(sample.totalMs.toFixed(3)),
				})
			}
		}
		return samples
	})

export class ArtifactMountTestWorker extends Cloudflare.Worker<
	ArtifactMountTestWorker,
	WorkerFixture
>()("ArtifactMountTestWorker") {}

export default ArtifactMountTestWorker.make(
	{ main: import.meta.url, compatibility: { date: COMPATIBILITY_DATE }, dev: { port: 1390 } },
	Effect.gen(function* () {
		const bucket = yield* Cloudflare.R2.ReadWriteBucket(
			yield* Cloudflare.R2.Bucket("ArtifactMountFixtureBucket", { forceDestroy: true }),
		)
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (path === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				if (path === "/staging/qualify") {
					return HttpServerResponse.jsonUnsafe(yield* qualifyConditionalPut(bucket))
				}
				if (path === "/staging/ownership-concurrency") {
					return HttpServerResponse.jsonUnsafe(yield* verifyArtifactOwnershipInWorkerd(bucket))
				}
				if (path === "/staging/store-file-and-purge") {
					return HttpServerResponse.jsonUnsafe(yield* verifyStoreFileAndPurgeInWorkerd(bucket))
				}
				const [, route, fileCount, distribution, strategy, extra] = path.split("/")
				if (
					route === "staging" &&
					(fileCount === "2" || fileCount === "64") &&
					(distribution === "cold" || distribution === "warm" || distribution === "mixed") &&
					(strategy === "head" || strategy === "conditional") &&
					extra === undefined
				) {
					return HttpServerResponse.jsonUnsafe(
						yield* measureStaging(bucket, Number(fileCount), distribution, strategy),
					)
				}
				const index = Number(path.slice(1))
				const measurement = String(index) === path.slice(1) ? mountReadCases[index] : undefined
				if (measurement === undefined) {
					return HttpServerResponse.empty({ status: 404 })
				}
				const [, size, files] = measurement
				const scope = `fixture-${size}-${files}`
				const blob = artifactBlobKey(scope, mountFixtureArtifactId, mountFixtureBlobHash)
				const manifest = artifactManifestKey(scope, mountFixtureArtifactId, mountFixturePinHash)
				if ((yield* bucket.head(manifest)) === null) {
					const bytes = Stream.range(0, Math.ceil(size / mountReadChunkBytes) - 1, 1).pipe(
						Stream.map((chunk) => {
							const offset = chunk * mountReadChunkBytes
							return mountFixtureBytes(offset, Math.min(mountReadChunkBytes, size - offset))
						}),
					)
					yield* bucket.put(blob, bytes, { contentLength: size })
					yield* bucket.put(manifest, JSON.stringify(mountFixtureManifest(size, files)))
				}
				const runtime = yield* RuntimeContext
				const reader = artifactReads(scope, bucket, (effect) =>
					effect.pipe(
						Effect.mapError((cause) => new ArtifactStoreError({ cause })),
						Effect.provideService(RuntimeContext, runtime),
					),
				)
				const samples = yield* measureMountReads(measurement, reader)
				return HttpServerResponse.jsonUnsafe(samples)
			}).pipe(Effect.orDie),
		}
	}).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
)
