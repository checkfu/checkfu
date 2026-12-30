import { makeDownloadLinks } from "./DownloadLinks.ts"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import { ArtifactId, decodeMadeFrom, encodeMadeFrom } from "@checkfu/domain/Artifact"
import type { MadeFrom } from "@checkfu/domain/Artifact"
import type { FileId } from "@checkfu/domain/File"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Stream from "effect/Stream"
import { MAX_INLINE_FILE_BYTES, buildArtifactVersion } from "../Artifacts/ArtifactFiles.ts"
import type {
	ArtifactManifest,
	ArtifactVersionEntry,
	ArtifactVersionFileInput,
	BuiltArtifactVersion,
} from "../Artifacts/ArtifactFiles.ts"
import { ArtifactStore, ArtifactStoreError } from "../Artifacts/ArtifactStore.ts"
import { FileStore } from "../Files/FileStore.ts"
import { RepeatsPlatformEvent, ResourceEvents, announceSaved } from "../ResourceEvents.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantStub } from "../Tenant/TenantClient.ts"
import { agentVersionRef, startsSessions } from "../Tenant/TenantResourceStore.ts"
import type { TenantSkillUser } from "../Tenant/TenantResourceStore.ts"
import type {
	TenantArtifactRecord,
	TenantArtifactVersionRecord,
	TenantFileRecord,
} from "../Tenant/TenantStore.ts"
import { CheckfuApi } from "./Api.ts"
import { makeArtifactInputs } from "../Artifacts/ArtifactInputs.ts"
import { stored } from "../Artifacts/ArtifactReadSupport.ts"
import {
	canonicalJsonDigest,
	handled,
	orCommitted,
	reject,
	retryAfterCommit,
	reusedKey,
} from "./HttpHelpers.ts"
import { checkAutomationArchiveConflict, refuseWhileClaimed } from "./ArchiveInventory.ts"
import { serveBytes } from "./ServedBytes.ts"
import { hydratePage, listPage } from "./Listing.ts"
import { keyedWorkspaceCreationId, randomCreationId } from "./ResourceCreation.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const encodeContent = (bytes: Uint8Array) => {
	try {
		return { encoding: "utf8" as const, content: strictUtf8.decode(bytes) }
	} catch {
		return { encoding: "base64" as const, content: Base64.encode(bytes) }
	}
}

interface LocatedVersion {
	readonly version: number
	readonly manifest: string
	readonly made_from: string
	readonly file_count: number
	readonly total_bytes: number
	readonly created_at: DateTime.Utc
}

const locatedVersionFromRow = (row: TenantArtifactVersionRecord): LocatedVersion => ({
	version: row.version,
	manifest: row.manifest,
	made_from: row.made_from,
	file_count: row.file_count,
	total_bytes: row.total_bytes,
	created_at: DateTime.makeUnsafe(row.created_at),
})

const filesOf = (manifest: ArtifactManifest) => ({
	file_count: manifest.files.length,
	total_bytes: manifest.files.reduce((total, file) => total + file.size, 0),
	files: manifest.files,
})

const artifactResource = (
	id: ArtifactId,
	state: TenantArtifactRecord,
	manifest: ArtifactManifest,
) => ({
	id,
	type: "artifact" as const,
	name: state.name,
	version: state.version,
	made_from: decodeMadeFrom(state.made_from),
	...filesOf(manifest),
	created_at: DateTime.makeUnsafe(state.created_at),
	updated_at: DateTime.makeUnsafe(state.updated_at),
})

const artifactSummary = (id: ArtifactId, state: TenantArtifactRecord) => ({
	id,
	type: "artifact" as const,
	name: state.name,
	version: state.version,
	made_from: decodeMadeFrom(state.made_from),
	file_count: state.file_count,
	total_bytes: state.total_bytes,
	created_at: DateTime.makeUnsafe(state.created_at),
	updated_at: DateTime.makeUnsafe(state.updated_at),
})

const versionResource = (id: ArtifactId, found: LocatedVersion, manifest: ArtifactManifest) => ({
	type: "artifact_version" as const,
	artifact_id: id,
	version: found.version,
	made_from: decodeMadeFrom(found.made_from),
	...filesOf(manifest),
	created_at: found.created_at,
})

const versionSummary = (id: ArtifactId, found: LocatedVersion) => ({
	type: "artifact_version" as const,
	artifact_id: id,
	version: found.version,
	made_from: decodeMadeFrom(found.made_from),
	file_count: found.file_count,
	total_bytes: found.total_bytes,
	created_at: found.created_at,
})

const versionPage = (id: ArtifactId, version: number): string =>
	`page_${encodeURIComponent(id)}:${version}`

const interrupted = reject(503, "The create took too long; retry the request.")

const skillUserName = ({
	agent_id,
	name,
	version,
	current,
	experiment,
	profiles,
}: TenantSkillUser) => {
	if (current) {
		return `${name} (${agent_id})`
	}
	const holders = [
		...profiles.map((profile) => `its profile "${profile}"`),
		...(experiment ? ["its running experiment"] : []),
	]
	return `version ${version} of ${name} (${agent_id}), which ${holders.join(" and ")} ${holders.length === 1 ? "uses" : "use"}`
}

const rejectSkillInUse = (id: ArtifactId, users: ReadonlyArray<TenantSkillUser>) =>
	reject(
		409,
		`Artifact ${id} is a skill of ${users.map(skillUserName).join("; ")}. ${
			users.every(({ current }) => current)
				? "Remove it from their skills first"
				: "Remove it from their skills, move the profiles and end the experiments first"
		}: their sessions cannot start without it.`,
		{ resource_id: id },
	)

export const artifactReads = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* ArtifactStore

	const requireActive = (id: ArtifactId, workspaceId?: WorkspaceId) =>
		Effect.gen(function* () {
			const state =
				workspaceId === undefined
					? yield* tenants.getArtifactById(id)
					: yield* tenants.forTenant(workspaceId).getArtifactV2(id)
			if (
				state === null ||
				state.status !== "active" ||
				(workspaceId !== undefined && state.workspace_id !== workspaceId)
			) {
				return yield* reject(404, `Artifact ${id} not found.`, { resource_id: id })
			}
			return state
		})

	const missingBytes = (id: ArtifactId, detail: Record<string, string>) =>
		Effect.gen(function* () {
			yield* requireActive(id)
			yield* Effect.logError("Artifact bytes are missing", { artifact_id: id, ...detail })
			return yield* reject(500, "Failed to load artifact files.")
		})

	const loadManifest = (id: ArtifactId, manifestHash: string) =>
		Effect.gen(function* () {
			const manifest = yield* stored(store.getManifest(id, manifestHash))
			return manifest ?? (yield* missingBytes(id, { manifest: manifestHash }))
		})

	const readArtifact = (id: ArtifactId, state: TenantArtifactRecord) =>
		Effect.gen(function* () {
			return artifactResource(id, state, yield* loadManifest(id, state.manifest))
		})

	const retrieve = (id: ArtifactId, workspaceId?: WorkspaceId) =>
		Effect.flatMap(requireActive(id, workspaceId), (state) => readArtifact(id, state))

	return {
		requireActive,
		missingBytes,
		loadManifest,
		readArtifact,
		retrieve,
	}
})

type FileSource =
	| { readonly file_id: FileId; readonly size: number }
	| { readonly artifact_id: ArtifactId; readonly size: number }

export interface ResolvedFiles {
	readonly files: ReadonlyArray<ArtifactVersionEntry>
	readonly sources: ReadonlyMap<string, FileSource>
	readonly unavailable: FileId | undefined
}

export const checkSourceArtifactPaths = (
	from: ArtifactId,
	manifest: ArtifactManifest,
	paths: ReadonlyArray<string>,
) =>
	Effect.gen(function* () {
		const taken = new Set(manifest.files.map((file) => file.path))
		const clash = paths.find((path) => taken.has(path))
		if (clash !== undefined) {
			return yield* reject(
				400,
				`${clash} comes from artifact ${from} and cannot be replaced. Leave it out, or make the version without made_from.`,
			)
		}
	})

export const startedFrom = (from: ArtifactId, manifest: ArtifactManifest, own: ResolvedFiles) =>
	Effect.gen(function* () {
		yield* checkSourceArtifactPaths(
			from,
			manifest,
			own.files.map(({ path }) => path),
		)
		const sources = new Map(own.sources)
		for (const file of manifest.files) {
			if (!sources.has(file.sha256)) {
				sources.set(file.sha256, { artifact_id: from, size: file.size })
			}
		}
		const merged: ResolvedFiles = {
			files: [...manifest.files, ...own.files],
			sources,
			unavailable: own.unavailable,
		}
		return merged
	})

export const resolveFiles = (
	entries: ReadonlyArray<ArtifactVersionFileInput>,
	states: ReadonlyMap<FileId, TenantFileRecord | null>,
	workspaceId?: WorkspaceId,
	nowMs?: number,
) =>
	Effect.gen(function* () {
		const currentMs = nowMs ?? (yield* Clock.currentTimeMillis)
		const resolved: Array<ArtifactVersionEntry> = []
		const unavailable = Array.from(states).find(
			([, file]) =>
				file !== null &&
				!file.internal &&
				file.status === "deleted" &&
				(file.expires_at === null || file.expires_at > currentMs) &&
				(workspaceId === undefined || file.workspace_id === workspaceId),
		)?.[0]
		const sources = new Map<string, FileSource>()
		for (const entry of entries) {
			if (!("file_id" in entry)) {
				resolved.push(entry)
				continue
			}
			const file = states.get(entry.file_id)
			if (
				file === undefined ||
				file === null ||
				file.internal ||
				(file.status !== "ready" && file.status !== "deleted") ||
				(file.expires_at !== null && file.expires_at <= currentMs) ||
				(workspaceId !== undefined && file.workspace_id !== workspaceId)
			) {
				return yield* reject(404, `File ${entry.file_id} not found.`, {
					resource_id: entry.file_id,
				})
			}
			sources.set(file.sha256, {
				file_id: entry.file_id,
				size: file.size,
			})
			resolved.push({
				path: entry.path,
				sha256: file.sha256,
				size: file.size,
				content_type: entry.content_type ?? file.content_type,
			})
		}
		return { files: resolved, sources, unavailable }
	})

export const artifactWrites = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* ArtifactStore
	const fileStore = yield* FileStore
	const digest = yield* Digest.Digest
	const { loadManifest, missingBytes } = yield* artifactReads

	const build = (files: ReadonlyArray<ArtifactVersionEntry>, kept?: ReadonlyMap<string, number>) =>
		buildArtifactVersion(digest, files, kept).pipe(
			Effect.catchTag("InvalidArtifactFiles", (error) => reject(400, error.message)),
		)

	const loadFiles = (ids: ReadonlyArray<FileId>, workspaceId?: WorkspaceId) =>
		Effect.gen(function* () {
			return new Map(
				yield* Effect.forEach(
					new Set(ids),
					(file_id) =>
						Effect.map(
							workspaceId === undefined
								? tenants.getFileById(file_id)
								: tenants.forTenant(workspaceId).getFile(file_id),
							(state) => [file_id, state] as const,
						),
					{ concurrency: 8 },
				),
			)
		})

	const fromFiles = (entries: ReadonlyArray<ArtifactVersionFileInput>, workspaceId?: WorkspaceId) =>
		Effect.gen(function* () {
			const states = yield* loadFiles(
				entries.flatMap((entry) => ("file_id" in entry ? [entry.file_id] : [])),
				workspaceId,
			)
			const nowMs = yield* Clock.currentTimeMillis
			return yield* resolveFiles(entries, states, workspaceId, nowMs)
		})

	const copyIn = (
		id: ArtifactId,
		{
			sources,
			unavailable,
		}: {
			readonly sources: ReadonlyMap<string, FileSource>
			readonly unavailable: FileId | undefined
		},
		reservation: number | null,
	) =>
		Effect.gen(function* () {
			if (unavailable !== undefined) {
				return yield* reject(404, `File ${unavailable} not found.`, { resource_id: unavailable })
			}
			yield* Effect.forEach(
				sources,
				([sha256, source]) =>
					Effect.gen(function* () {
						if ((yield* stored(store.blobSize(id, sha256))) !== null) {
							return
						}
						const { size } = source
						const named =
							"file_id" in source ? `File ${source.file_id}` : `Artifact ${source.artifact_id}`
						const body =
							"file_id" in source
								? yield* fileStore.content(source.file_id).pipe(
										Effect.map((content) =>
											content === null
												? null
												: content.pipe(
														Stream.mapError((cause) => new ArtifactStoreError({ cause })),
													),
										),
										Effect.catchTag("FileStoreError", (error) =>
											Effect.andThen(
												Effect.logError("File storage failed", error),
												reject(503, "File storage is unavailable. Retry the request."),
											),
										),
									)
								: yield* stored(store.blobStream(source.artifact_id, sha256))
						if (body === null) {
							return "file_id" in source
								? yield* reject(404, `${named} not found.`, { resource_id: named })
								: yield* missingBytes(source.artifact_id, { sha256 })
						}
						const copied = yield* stored(store.putBlob(id, sha256, body, size, reservation)).pipe(
							Effect.catchTags({
								ArtifactPurged: () => reject(404, `Artifact ${id} not found.`, { resource_id: id }),
							}),
						)
						if (copied === "mismatch") {
							yield* Effect.logError("A source's bytes do not match their sha256", {
								named,
								sha256,
							})
							return yield* reject(500, `${named} could not be read.`)
						}
					}),
				{ concurrency: 4, discard: true },
			)
		})

	const stage = (id: ArtifactId, built: BuiltArtifactVersion | null, reservation: number | null) =>
		stored(store.stage(id, built, reservation)).pipe(
			Effect.catchTags({
				ArtifactPurged: () => reject(404, `Artifact ${id} not found.`, { resource_id: id }),
			}),
		)

	const releaseUnfinished = (tenant: TenantStub, id: ArtifactId, reservation: number) =>
		Effect.gen(function* () {
			const expired = yield* tenant
				.expireArtifactReservationV2(id, reservation)
				.pipe(Effect.catchDefect(() => Effect.succeed(false)))
			if (expired) {
				yield* store.release(id, reservation).pipe(
					Effect.ignore,
					Effect.catchDefect(() => Effect.void),
				)
			}
		})

	const keptIn = (
		id: ArtifactId,
		files: ReadonlyArray<ArtifactVersionFileInput>,
		manifestHash: string,
	) =>
		Effect.gen(function* () {
			const kept = new Map<string, number>()
			if (!files.some((file) => "sha256" in file)) {
				return kept
			}
			for (const file of (yield* loadManifest(id, manifestHash)).files) {
				kept.set(file.sha256, file.size)
			}
			return kept
		})

	return {
		build,
		loadFiles,
		fromFiles,
		copyIn,
		stage,
		releaseUnfinished,
		keptIn,
		loadManifest,
	}
})

export const ArtifactsLive = HttpApiBuilder.group(CheckfuApi, "artifacts", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const store = yield* ArtifactStore
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const publishEvent = yield* ResourceEvents
		const { requireActive, missingBytes, loadManifest, retrieve } = yield* artifactReads

		const { build, fromFiles, copyIn, stage, releaseUnfinished, keptIn } = yield* artifactWrites
		const { artifactVersion, inspectSkill } = yield* makeArtifactInputs

		const manifestOf = (id: ArtifactId, hash: string, built?: BuiltArtifactVersion) =>
			built !== undefined && built.manifest_hash === hash
				? Effect.succeed(built.manifest)
				: loadManifest(id, hash)

		const locateVersion = (id: ArtifactId, state: TenantArtifactRecord, version: number) =>
			Effect.gen(function* () {
				if (version < 1 || version > state.version) {
					return yield* reject(404, `Artifact ${id} has no version ${version}.`)
				}
				const row = yield* tenants.forTenant(state.workspace_id).getArtifactVersionV2(id, version)
				if (row !== null) {
					return locatedVersionFromRow(row)
				}
				if (version === state.version) {
					const head: LocatedVersion = {
						version,
						manifest: state.manifest,
						made_from: state.made_from,
						file_count: state.file_count,
						total_bytes: state.total_bytes,
						created_at: DateTime.makeUnsafe(state.updated_at),
					}
					return head
				}
				return yield* reject(404, `Artifact ${id} has no version ${version}.`)
			})

		const startingFrom = (
			source: MadeFrom | undefined,
			own: ResolvedFiles,
			workspaceId: WorkspaceId,
		) =>
			Effect.gen(function* () {
				if (source === undefined) {
					return own.files.length === 0
						? yield* reject(
								400,
								"A version needs files, or made_from naming a version to start from.",
							)
						: { ...own, made_from: "" }
				}
				const from = source.artifact_id
				const found = yield* locateVersion(
					from,
					yield* requireActive(from, workspaceId),
					source.version,
				)
				return {
					...(yield* startedFrom(from, yield* loadManifest(from, found.manifest), own)),
					made_from: encodeMadeFrom(source),
				}
			})

		const keepsSourceFiles = (
			version: number,
			source: MadeFrom,
			files: ReadonlyArray<{ readonly path: string }>,
			workspaceId: WorkspaceId,
		) =>
			Effect.gen(function* () {
				const from = source.artifact_id
				const state = yield* tenants.forTenant(workspaceId).getArtifactV2(from)
				if (state?.status === "deleted") {
					return
				}
				if (state === null || state.status !== "active" || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Artifact ${from} not found.`, { resource_id: from })
				}
				const found = yield* locateVersion(from, state, source.version)
				const manifest = yield* loadManifest(from, found.manifest)
				const sent = new Set(files.map(({ path }) => path))
				const left = manifest.files.map(({ path }) => path).filter((path) => !sent.has(path))
				if (left.length > 0) {
					return yield* reject(
						400,
						`Version ${version} was made from artifact ${from} version ${source.version}, and this version leaves out its ${left.join(", ")}. Send made_from again to keep its files, or send them in files.`,
					)
				}
			})

		const loadVersion = (
			id: ArtifactId,
			version: number,
			workspaceId: WorkspaceId,
			built?: BuiltArtifactVersion,
		) =>
			Effect.gen(function* () {
				const found = yield* locateVersion(id, yield* requireActive(id, workspaceId), version)
				return { found, manifest: yield* manifestOf(id, found.manifest, built) }
			})

		const writeRequest = (payload: {
			readonly files?: ReadonlyArray<ArtifactVersionFileInput>
			readonly made_from?: MadeFrom
			readonly name?: string
		}) =>
			canonicalJsonDigest(digest, {
				name: payload.name,
				made_from: payload.made_from,
				files: (payload.files ?? []).toSorted((a, b) =>
					a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
				),
			})

		const announceVersion = Effect.fn("Artifacts.announceVersion")(function* (
			id: ArtifactId,
			workspaceId: WorkspaceId,
			state: TenantArtifactRecord,
			version: number,
			created = false,
		) {
			const first = version === 1
			const pending = first ? state.pending_creation : state.pending_version_at !== undefined
			if (!pending && !created) {
				return
			}
			const event = first ? "artifact.created" : "artifact.version_added"
			yield* publishEvent({
				event_id: `evt_artifact_${id}_${version}`,
				event_type: event,
				resource_type: "artifact",
				resource_id: id,
				workspace_id: workspaceId,
				occurred_at: first ? state.created_at : (state.pending_version_at ?? state.updated_at),
			}).pipe(Effect.provideService(RepeatsPlatformEvent, pending === true))
			if (pending) {
				yield* tenants.forTenant(workspaceId).confirmResourceEvent(id, event, version)
			}
		})

		const createdArtifact = (
			id: ArtifactId,
			state: TenantArtifactRecord,
			built?: BuiltArtifactVersion,
		) =>
			Effect.gen(function* () {
				if (state.status === "deleted") {
					return yield* reject(404, `Artifact ${id} was deleted after creation committed.`)
				}
				const found = yield* locateVersion(id, state, 1)
				const manifest = yield* manifestOf(id, found.manifest, built)
				return artifactResource(
					id,
					{
						...state,
						version: 1,
						made_from: found.made_from,
						updated_at: state.created_at,
					},
					manifest,
				)
			})

		const links = yield* makeDownloadLinks
		const loadFile = (id: ArtifactId, version: number, workspaceId: WorkspaceId, path: string) =>
			Effect.gen(function* () {
				const { manifest } = yield* loadVersion(id, version, workspaceId)
				const file = manifest.files.find((entry) => entry.path === path)
				if (file === undefined) {
					return yield* reject(404, `Artifact ${id} version ${version} has no file "${path}".`)
				}
				return file
			})
		const download = (
			request: HttpServerRequest.HttpServerRequest,
			id: ArtifactId,
			version: number,
			workspaceId: WorkspaceId,
			path: string,
			expected?: string,
		) =>
			Effect.gen(function* () {
				const file = yield* loadFile(id, version, workspaceId, path)
				if (expected !== undefined && expected !== file.sha256) {
					return yield* reject(404, "File changed.")
				}
				return yield* serveBytes(request, {
					etag: `"${file.sha256}"`,
					size: file.size,
					contentType: file.content_type,
					filename: file.path.slice(file.path.lastIndexOf("/") + 1),
					read: (range) =>
						Effect.gen(function* () {
							return (
								(yield* stored(store.blobStream(id, file.sha256, range))) ??
								(yield* missingBytes(id, { sha256: file.sha256 }))
							)
						}),
				})
			})
		const deleteArtifact = (id: ArtifactId, expectedVersion: number | null) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const tenant = tenants.forTenant(workspaceId)
				const changed = (version: number) =>
					reject(
						409,
						`Artifact ${id} is now at version ${version}. Review the latest version before deleting.`,
						{ resource_id: id },
					)
				const state = yield* tenant.getArtifactV2(id)
				if (state === null || state.status === "" || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Artifact ${id} not found.`, { resource_id: id })
				}
				if (expectedVersion !== null && state.version !== expectedVersion) {
					return yield* changed(state.version)
				}
				if (state.status !== "deleted") {
					const versions = yield* tenant.skillUsers(workspaceId, id)
					const users = versions.filter(startsSessions)
					if (users.length > 0) {
						return yield* rejectSkillInUse(id, users)
					}
					yield* checkAutomationArchiveConflict(
						tenants,
						{
							field: "artifact_id",
							id,
							versions: versions.map(({ agent_id, version }) => agentVersionRef(agent_id, version)),
						},
						workspaceId,
					)
					const deleted = yield* refuseWhileClaimed(
						workspaceId,
						expectedVersion === null
							? tenant.deleteUnusedArtifact(workspaceId, id)
							: tenant.deleteUnusedArtifactIfVersion(workspaceId, id, expectedVersion),
					)
					if (deleted?.status === "version_conflict") {
						return yield* changed(deleted.version)
					}
					if (deleted === null && expectedVersion !== null) {
						return yield* reject(404, `Artifact ${id} not found.`, { resource_id: id })
					}
					if (deleted !== null && "users" in deleted) {
						return yield* rejectSkillInUse(id, deleted.users)
					}
					if (deleted !== null) {
						yield* announceSaved(publishEvent)({
							event_id: `evt_artifact_deleted_${id}_${deleted.updated_at}`,
							event_type: "artifact.deleted",
							resource_type: "artifact",
							resource_id: id,
							workspace_id: workspaceId,
							occurred_at: deleted.updated_at,
						})
					}
				}
				yield* stored(store.purge(id))
				yield* tenant.confirmBytePurge("artifact", id)
				return { id, type: "artifact_deleted" as const }
			})

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const idempotencyKey = headers["idempotency-key"]
					const id =
						idempotencyKey === undefined
							? ArtifactId.make(yield* randomCreationId(random, "artifact"))
							: ArtifactId.make(
									yield* keyedWorkspaceCreationId(digest, "artifact", idempotencyKey, workspaceId),
								)
					const request = idempotencyKey === undefined ? "" : yield* writeRequest(payload)
					const existing = yield* tenant.getArtifactV2(id)
					if (idempotencyKey !== undefined && existing !== null && existing.status !== "") {
						if (existing.creation_request !== request || existing.workspace_id !== workspaceId) {
							return yield* reusedKey
						}
						if (existing.status === "active") {
							yield* announceVersion(id, workspaceId, existing, 1)
						}
						return yield* createdArtifact(id, existing)
					}
					const resolved = yield* startingFrom(
						payload.made_from,
						yield* fromFiles(payload.files ?? [], workspaceId),
						workspaceId,
					)
					const built = yield* build(resolved.files)
					let reservation = 0
					if (existing === null || existing.status === "") {
						const reserved = yield* tenant.reserveArtifactV2({ id, workspace_id: workspaceId })
						if (reserved.status === "reserved") {
							reservation = reserved.reservation
							const releaseReservation = releaseUnfinished(tenant, id, reservation)
							yield* Effect.gen(function* () {
								yield* stage(id, null, reservation)
								yield* copyIn(id, resolved, reservation)
								yield* stage(id, built, reservation)
							}).pipe(
								Effect.onError((cause) =>
									Cause.hasDies(cause) ? Effect.void : releaseReservation,
								),
							)
						}
					}
					// A cut after the create leaves a record that a retry finds complete, so its row comes first.
					yield* tenants.directory.registerArtifactDirectory(id, workspaceId)
					const created = yield* tenant.createArtifactV2({
						id,
						workspace_id: workspaceId,
						reservation,
						name: payload.name,
						manifest: built.manifest_hash,
						capabilities: "",
						made_from: resolved.made_from,
						creation_request: request,
						pending_creation: idempotencyKey !== undefined,
						file_count: built.file_count,
						total_bytes: built.total_bytes,
					})
					if (created.status === "reservation_lapsed") {
						return yield* interrupted
					}
					if (created.status === "already_exists") {
						if (
							idempotencyKey !== undefined &&
							created.artifact.creation_request === request &&
							created.artifact.workspace_id === workspaceId
						) {
							if (created.artifact.status === "active") {
								yield* announceVersion(id, workspaceId, created.artifact, 1)
							}
							return yield* createdArtifact(id, created.artifact, built)
						}
						return yield* reusedKey
					}
					if (created.status !== "ok") {
						return yield* interrupted
					}
					yield* announceVersion(id, workspaceId, created.artifact, created.artifact.version, true)
					return yield* createdArtifact(id, created.artifact, built).pipe(
						orCommitted(retryAfterCommit(`Artifact ${id} could not be read back.`)),
					)
				}).pipe(
					Effect.catchTag("ArtifactReservationStale", () => interrupted),
					handled,
				),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const page = yield* tenants.forTenant(workspaceId).listArtifactsV2({
						workspace_id: workspaceId,
						order: query.order ?? "desc",
						...(query.name === undefined ? {} : { name_contains: query.name }),
						...(query.page === undefined ? {} : { cursor: query.page }),
						...(query.limit === undefined ? {} : { limit: query.limit }),
					})
					const summaries = page.data.map((state) =>
						artifactSummary(ArtifactId.make(state.id), state),
					)
					return listPage(summaries, page.next_cursor)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					retrieve(params.artifact_id, workspaceId),
				).pipe(handled),
			)
			.handle("inspectSkill", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const pinned = yield* artifactVersion({ ...params, ...query }, workspaceId)
					return { ...(yield* inspectSkill(pinned)), version: pinned.version }
				}).pipe(handled),
			)
			.handle("delete", ({ params }) => deleteArtifact(params.artifact_id, null).pipe(handled))
			.handle("deleteIfVersion", ({ params, query }) =>
				deleteArtifact(params.artifact_id, query.expected_version).pipe(handled),
			)
			.handle("createVersion", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const id = params.artifact_id
					const state = yield* requireActive(id, workspaceId)
					const sent = payload.files ?? []
					const request = yield* writeRequest(payload)
					if (state.version !== payload.version) {
						if (state.version === payload.version + 1 && state.version_request === request) {
							yield* announceVersion(id, workspaceId, state, state.version)
							const replay = yield* loadVersion(id, state.version, workspaceId)
							return versionResource(id, replay.found, replay.manifest)
						}
						return yield* reject(
							409,
							`Artifact ${id} is at version ${state.version}, not ${payload.version}.`,
						)
					}
					const resolved = yield* startingFrom(
						payload.made_from,
						yield* fromFiles(sent, workspaceId),
						workspaceId,
					)
					const previous = payload.made_from === undefined ? decodeMadeFrom(state.made_from) : null
					if (previous !== null) {
						yield* keepsSourceFiles(state.version, previous, resolved.files, workspaceId)
					}
					const built = yield* build(resolved.files, yield* keptIn(id, sent, state.manifest))
					yield* copyIn(id, resolved, null)
					yield* stage(id, built, null)
					// Only the latest version can be replayed after a failed write.
					if (state.pending_version_at !== undefined) {
						yield* announceVersion(id, workspaceId, state, state.version)
					}
					const added = yield* tenant.addArtifactVersionV2({
						id,
						expected_version: payload.version,
						manifest: built.manifest_hash,
						capabilities: "",
						made_from: resolved.made_from,
						version_request: request,
						publish_version: true,
						file_count: built.file_count,
						total_bytes: built.total_bytes,
					})
					if (added.status === "not_found") {
						return yield* reject(404, `Artifact ${id} not found.`, { resource_id: id })
					}
					if (added.status === "version_conflict") {
						const current = yield* tenant.getArtifactV2(id)
						if (
							current !== null &&
							current.status === "active" &&
							current.version === payload.version + 1 &&
							current.version_request === request
						) {
							yield* announceVersion(id, workspaceId, current, current.version)
							const replay = yield* loadVersion(id, current.version, workspaceId)
							return versionResource(id, replay.found, replay.manifest)
						}
						return yield* reject(
							409,
							`Artifact ${id} is at version ${current?.version ?? state.version}, not ${payload.version}.`,
						)
					}
					if (added.status !== "ok") {
						return yield* reject(500, "Failed to save artifact version.")
					}
					yield* announceVersion(id, workspaceId, added.artifact, added.artifact.version, true)
					const result = yield* loadVersion(id, added.artifact.version, workspaceId, built).pipe(
						orCommitted(
							retryAfterCommit(
								`Artifact ${id} version ${added.artifact.version} could not be read back.`,
							),
						),
					)
					return versionResource(id, result.found, result.manifest)
				}).pipe(
					Effect.catchTag("ArtifactReservationStale", () => interrupted),
					handled,
				),
			)
			.handle("listVersions", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const id = params.artifact_id
					const state = yield* requireActive(id, workspaceId)
					const start =
						query.page === undefined
							? state.version
							: Number(query.page.slice(query.page.lastIndexOf(":") + 1))
					if (
						query.page !== undefined &&
						(!Number.isSafeInteger(start) ||
							start < 1 ||
							start > state.version ||
							versionPage(id, start) !== query.page)
					) {
						return yield* reject(400, "Invalid artifact version page.")
					}
					const size = Math.min(start, query.limit ?? 50)
					const page = yield* tenant.listArtifactVersionsV2({
						artifact_id: id,
						order: "desc",
						after_version: start + 1,
						limit: size,
					})
					const { data, firstOmitted } = yield* hydratePage(page.data, (row) =>
						Effect.succeed(versionSummary(id, locatedVersionFromRow(row))),
					)
					const next =
						firstOmitted !== undefined
							? firstOmitted.version
							: page.next_cursor === null
								? 0
								: Number(page.next_cursor) - 1
					return listPage(data, next > 0 ? versionPage(id, next) : null)
				}).pipe(handled),
			)
			.handle("getVersion", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const { found, manifest } = yield* loadVersion(
						params.artifact_id,
						params.version,
						workspaceId,
					)
					return versionResource(params.artifact_id, found, manifest)
				}).pipe(handled),
			)
			.handleRaw("getFileContent", ({ params, query, request }) =>
				Effect.gen(function* () {
					return yield* download(
						request,
						params.artifact_id,
						params.version,
						yield* CurrentWorkspace,
						query.file,
					)
				}).pipe(handled),
			)
			.handle("createLink", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const id = params.artifact_id
					const { version, file, expires_in_seconds } = payload
					const entry = yield* loadFile(id, version, workspace, file)
					return yield* links.create(
						workspace,
						{ group: "artifacts", id, version, file },
						entry.sha256,
						expires_in_seconds,
					)
				}).pipe(handled),
			)
			.handleRaw("download", ({ params, request, query }) =>
				Effect.gen(function* () {
					const { target, workspace, sha256 } = yield* links.verify(query.token, params.artifact_id)
					if (target.group !== "artifacts") {
						return yield* reject(404, "Invalid download link.")
					}
					return yield* download(request, target.id, target.version, workspace, target.file, sha256)
				}).pipe(handled),
			)
			.handle("getFile", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.artifact_id
					const file = yield* loadFile(id, params.version, workspaceId, query.file)
					if (file.size > MAX_INLINE_FILE_BYTES) {
						return yield* reject(
							400,
							`File "${file.path}" is ${file.size} bytes, too large to return as JSON; download it with checkfu artifacts download or from GET /v1/artifacts/${id}/versions/${params.version}/content?file=${encodeURIComponent(file.path)}.`,
						)
					}
					const bytes =
						(yield* stored(store.getBlob(id, file.sha256))) ??
						(yield* missingBytes(id, { sha256: file.sha256 }))
					return {
						type: "artifact_file" as const,
						path: file.path,
						sha256: file.sha256,
						size: file.size,
						content_type: file.content_type,
						...encodeContent(bytes),
					}
				}).pipe(handled),
			)
	}),
)
