import { FILE_MOUNT_ROOT, artifactsOf, filesOf, skillsOf } from "@checkfu/domain/Session"
import type { ArtifactMount, FileMount } from "@checkfu/domain/Session"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { cacheArtifactManifests } from "./Artifacts/ArtifactManifestCache.ts"
import { ArtifactStore } from "./Artifacts/ArtifactStore.ts"
import type { ByteRange } from "./Files/ByteRange.ts"
import { FileStore } from "./Files/FileStore.ts"
import { SessionResources } from "./SessionResources.ts"
import { TenantClient } from "./Tenant/TenantClient.ts"
import type { ArtifactFileInfo } from "./Workspace/SessionArtifacts.ts"

type Pinned = Pick<ArtifactMount, "artifact_id" | "manifest" | "mount_path">

class ArtifactBytesMissing extends Data.TaggedError("ArtifactBytesMissing")<{
	readonly artifact_id: string
	readonly missing: string
}> {}

const uploadPath = (file: FileMount) => file.mount_path.slice(FILE_MOUNT_ROOT.length + 1)

const inSubtree = (entry: string, path: string | null) =>
	path === null || entry === path || entry.startsWith(`${path}/`)

const missing = (artifactId: string, what: string) =>
	Effect.andThen(
		Effect.logError("Artifact bytes are missing", { artifact_id: artifactId, missing: what }),
		Effect.fail(new ArtifactBytesMissing({ artifact_id: artifactId, missing: what })),
	)

export const SessionArtifactAccess = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* cacheArtifactManifests(yield* ArtifactStore)
	const fileStore = yield* FileStore
	const resourcesOf = yield* SessionResources

	const isActiveArtifact = (artifactId: string) =>
		Effect.map(tenants.getArtifactById(artifactId), (record) => record?.status === "active")

	const pinnedManifest = (artifactId: string, manifestHash: string) =>
		Effect.gen(function* () {
			const found = yield* store.getManifest(artifactId, manifestHash)
			if (!(yield* isActiveArtifact(artifactId))) {
				return null
			}
			return found ?? (yield* missing(artifactId, `manifest ${manifestHash}`))
		})

	const pinnedBlob = (artifactId: string, sha256: string, range?: ByteRange) =>
		Effect.gen(function* () {
			const found = yield* store.getBlob(artifactId, sha256, range)
			if (found !== null) {
				return found
			}
			return (yield* isActiveArtifact(artifactId))
				? yield* missing(artifactId, `blob ${sha256}`)
				: null
		})

	const pinnedBy = (sessionId: string) =>
		Effect.map(
			resourcesOf(sessionId),
			(resources) =>
				new Map<string, Pinned>(
					[...artifactsOf(resources), ...skillsOf(resources)].map((pin) => [pin.mount_path, pin]),
				),
		)

	const uploadsOf = (sessionId: string) => Effect.map(resourcesOf(sessionId), filesOf)

	const filesOfPin = (pin: Pinned) =>
		Effect.map(pinnedManifest(pin.artifact_id, pin.manifest), (manifest) => manifest?.files ?? [])

	const readUpload = (file: FileMount, offset: number, length: number) =>
		Effect.gen(function* () {
			const record = yield* tenants.getFileById(file.file_id)
			if (record === null || record.status !== "ready") {
				return null
			}
			const available = Math.min(length, file.size - offset)
			return available <= 0
				? new Uint8Array()
				: yield* fileStore.read(file.file_id, { offset, length: available })
		})

	return {
		artifactMounts: (sessionId: string) =>
			Effect.map(resourcesOf(sessionId), (resources) => {
				const mounts = [...artifactsOf(resources), ...skillsOf(resources)].map(
					(pin) => pin.mount_path,
				)
				return filesOf(resources).length === 0 ? mounts : [...mounts, FILE_MOUNT_ROOT]
			}),
		artifactFiles: (sessionId: string, mountPath: string, path: string | null) =>
			Effect.gen(function* () {
				if (mountPath === FILE_MOUNT_ROOT) {
					const uploads = (yield* uploadsOf(sessionId)).filter((file) =>
						inSubtree(uploadPath(file), path),
					)
					const fileIds = new Set(uploads.map(({ file_id }) => file_id))
					const ready = new Set(
						yield* Effect.filter(
							fileIds,
							(id) => Effect.map(tenants.getFileById(id), (record) => record?.status === "ready"),
							{ concurrency: 8 },
						),
					)
					return uploads
						.filter(({ file_id }) => ready.has(file_id))
						.map((file): ArtifactFileInfo => ({
							path: uploadPath(file),
							size: file.size,
							identity: file.file_id,
						}))
				}
				const pin = (yield* pinnedBy(sessionId)).get(mountPath)
				return pin === undefined
					? []
					: (yield* filesOfPin(pin))
							.filter((file) => inSubtree(file.path, path))
							.map(({ path, size, sha256 }): ArtifactFileInfo => ({ path, size, identity: sha256 }))
			}),
		artifactRead: (
			sessionId: string,
			mountPath: string,
			path: string,
			offset: number,
			length: number,
		) =>
			Effect.gen(function* () {
				if (mountPath === FILE_MOUNT_ROOT) {
					const file = (yield* uploadsOf(sessionId)).find((entry) => uploadPath(entry) === path)
					return file === undefined ? null : yield* readUpload(file, offset, length)
				}
				const pin = (yield* pinnedBy(sessionId)).get(mountPath)
				if (pin === undefined) {
					return null
				}
				const file = (yield* filesOfPin(pin)).find((entry) => entry.path === path)
				if (file === undefined) {
					return null
				}
				const available = Math.min(length, file.size - offset)
				return available <= 0
					? new Uint8Array()
					: yield* pinnedBlob(pin.artifact_id, file.sha256, { offset, length: available })
			}),
	}
})
