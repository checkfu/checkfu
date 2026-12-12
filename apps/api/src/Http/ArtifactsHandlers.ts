import {
	ArtifactId,
	decodeCapabilities,
	decodeGrant,
	decodeMadeFrom,
	encodeGrant,
	encodeMadeFrom,
	grantAt,
} from "@checkfu/domain/Artifact"
import type { ArtifactAccessLevel, ArtifactDataGrant, MadeFrom } from "@checkfu/domain/Artifact"
import type { FileId } from "@checkfu/domain/File"
import { DELETED, LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import {
	ARTIFACT_DECLARATION_FILE,
	MAX_ARTIFACT_DECLARATION_BYTES,
	PublicationAddress,
} from "@checkfu/sdk/Schemas"
import type { ArtifactPublicationVisibility, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Base64 from "effect/encoding/Base64"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import { ArtifactDatabase } from "../ArtifactData/ArtifactDatabase.ts"
import {
	MAX_INLINE_FILE_BYTES,
	buildArtifactVersion,
	readDeclaration,
	SOURCE_ARTIFACT_DECLARATION_MESSAGE,
} from "../Artifacts/ArtifactFiles.ts"
import type {
	ArtifactManifest,
	ArtifactVersionEntry,
	ArtifactVersionFileInput,
	BuiltArtifactVersion,
} from "../Artifacts/ArtifactFiles.ts"
import { ArtifactStore, ArtifactStoreError } from "../Artifacts/ArtifactStore.ts"
import {
	encodePublicationVisibility,
	publicationVisibility,
} from "../Artifacts/ResolvePublication.ts"
import {
	DEFAULT_LINK_TTL_SECONDS,
	newPublicationToken,
	parsePublicationAddress,
	publicationAddress,
} from "../Content/ArtifactLink.ts"
import { ArtifactLinks } from "../Content/ArtifactLinks.ts"
import { retainInWorkerContext } from "../CloudflareWaitUntil.ts"
import { FileStore } from "../Files/FileStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import type {
	TenantArtifactRecord,
	TenantArtifactVersionRecord,
	TenantFileRecord,
	TenantListingUpsertRow,
} from "../Tenant/TenantStore.ts"
import { CheckfuApi } from "./Api.ts"
import { makeArtifactInputs } from "./ArtifactInputs.ts"
import { stored } from "./ArtifactReadSupport.ts"
import {
	canonicalJsonDigest,
	handled,
	orCommitted,
	reject,
	retryAfterCommit,
	reusedKey,
	sha256Json,
} from "./HttpHelpers.ts"
import { hydratePage, listPage } from "./Listing.ts"
import { keyedWorkspaceCreationId, randomCreationId } from "./ResourceCreation.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const KEEP_ACCESS = "" as const
const MAX_PUBLICATION_IDEMPOTENCY_ENTRIES = 4096
const PUBLICATION_CONFLICT_MESSAGE = "The artifact version or public address settings have changed."

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const encodeContent = (bytes: Uint8Array) => {
	try {
		return { encoding: "utf8" as const, content: strictUtf8.decode(bytes) }
	} catch {
		return { encoding: "base64" as const, content: Base64.encode(bytes) }
	}
}

interface PublicationCondition {
	readonly head_version: number
	readonly token: string
	readonly pinned_version: number
	readonly access: ArtifactAccessLevel | typeof KEEP_ACCESS
	readonly grant: string
	readonly visibility?: ArtifactPublicationVisibility
}

interface LocatedVersion {
	readonly version: number
	readonly manifest: string
	readonly capabilities: string
	readonly made_from: string
	readonly file_count: number
	readonly total_bytes: number
	readonly created_at: DateTime.Utc
}

const locatedVersionFromRow = (row: TenantArtifactVersionRecord): LocatedVersion => ({
	version: row.version,
	manifest: row.manifest,
	capabilities: row.capabilities,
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

interface Publication {
	readonly address: PublicationAddress
	readonly url: string
	readonly version: number | null
	readonly access: ArtifactAccessLevel
	readonly grants: ArtifactDataGrant
	readonly visibility?: ArtifactPublicationVisibility
	readonly published_at: DateTime.Utc
}

const artifactResource = (
	id: ArtifactId,
	state: TenantArtifactRecord,
	manifest: ArtifactManifest,
	publication: Publication | null,
) => ({
	id,
	type: "artifact" as const,
	name: state.name,
	version: state.version,
	capabilities: decodeCapabilities(state.capabilities),
	made_from: decodeMadeFrom(state.made_from),
	...filesOf(manifest),
	publication,
	created_at: DateTime.makeUnsafe(state.created_at),
	updated_at: DateTime.makeUnsafe(state.updated_at),
})

const artifactSummary = (
	id: ArtifactId,
	state: TenantArtifactRecord,
	publication: Publication | null,
) => ({
	id,
	type: "artifact" as const,
	name: state.name,
	version: state.version,
	capabilities: decodeCapabilities(state.capabilities),
	made_from: decodeMadeFrom(state.made_from),
	file_count: state.file_count,
	total_bytes: state.total_bytes,
	publication,
	created_at: DateTime.makeUnsafe(state.created_at),
	updated_at: DateTime.makeUnsafe(state.updated_at),
})

const versionResource = (id: ArtifactId, found: LocatedVersion, manifest: ArtifactManifest) => ({
	type: "artifact_version" as const,
	artifact_id: id,
	version: found.version,
	capabilities: decodeCapabilities(found.capabilities),
	made_from: decodeMadeFrom(found.made_from),
	...filesOf(manifest),
	created_at: found.created_at,
})

const versionSummary = (id: ArtifactId, found: LocatedVersion) => ({
	type: "artifact_version" as const,
	artifact_id: id,
	version: found.version,
	capabilities: decodeCapabilities(found.capabilities),
	made_from: decodeMadeFrom(found.made_from),
	file_count: found.file_count,
	total_bytes: found.total_bytes,
	created_at: found.created_at,
})

const versionPage = (id: ArtifactId, version: number): string =>
	`page_${encodeURIComponent(id)}:${version}`

const interrupted = reject(503, "The create took too long; retry the request.")

export const artifactListingRow = (
	record: TenantArtifactRecord,
	status: typeof LISTED | typeof DELETED,
): TenantListingUpsertRow => ({
	kind: "artifact",
	id: record.id,
	workspace_id: record.workspace_id,
	created_at: record.created_at,
	agent_id: null,
	status,
	resource_created_at: record.created_at,
	resource_name_search: listingSearchKey(record.name),
	resource_name_version: record.version,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

export const artifactReads = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const store = yield* ArtifactStore
	const links = yield* ArtifactLinks
	const { ownsVisibility, read: readVisibility } = yield* publicationVisibility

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
				return yield* reject(404, `Artifact ${id} not found.`)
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

	const publicationOf = (id: ArtifactId, state: TenantArtifactRecord) =>
		Effect.gen(function* () {
			if (state.publication_token === "") {
				return null
			}
			const address = PublicationAddress.make(publicationAddress(id, state.publication_token))
			const publication: Publication = {
				address,
				url: yield* links.publicationUrl(address),
				version: state.pinned_version === 0 ? null : state.pinned_version,
				access: state.public_access === "" ? "view" : state.public_access,
				grants: decodeGrant(state.public_grant),
				...(ownsVisibility ? { visibility: yield* readVisibility(id, state) } : {}),
				published_at: DateTime.makeUnsafe(state.published_at),
			}
			return publication
		})

	const readArtifact = (id: ArtifactId, state: TenantArtifactRecord) =>
		Effect.gen(function* () {
			return artifactResource(
				id,
				state,
				yield* loadManifest(id, state.manifest),
				yield* publicationOf(id, state),
			)
		})

	const retrieve = (id: ArtifactId, workspaceId?: WorkspaceId) =>
		Effect.flatMap(requireActive(id, workspaceId), (state) => readArtifact(id, state))

	return {
		requireActive,
		missingBytes,
		loadManifest,
		publicationOf,
		ownsVisibility,
		readVisibility,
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

const unusableDeclaration = (why: string) =>
	reject(400, `${ARTIFACT_DECLARATION_FILE} cannot be used: ${why}.`)

const declaredBy = (bytes: Uint8Array) => {
	const read = readDeclaration(bytes)
	return Result.isFailure(read) ? unusableDeclaration(read.failure) : Effect.succeed(read.success)
}

export const checkSourceArtifactPaths = (
	from: ArtifactId,
	manifest: ArtifactManifest,
	paths: ReadonlyArray<string>,
) =>
	Effect.gen(function* () {
		if (paths.includes(ARTIFACT_DECLARATION_FILE)) {
			return yield* reject(400, SOURCE_ARTIFACT_DECLARATION_MESSAGE)
		}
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
) =>
	Effect.gen(function* () {
		const resolved: Array<ArtifactVersionEntry> = []
		const unavailable = Array.from(states).find(
			([, file]) =>
				file !== null &&
				file.status === "deleted" &&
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
				file.status === "" ||
				(workspaceId !== undefined && file.workspace_id !== workspaceId)
			) {
				return yield* reject(404, `File ${entry.file_id} not found.`)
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
		loadFiles(
			entries.flatMap((entry) => ("file_id" in entry ? [entry.file_id] : [])),
			workspaceId,
		).pipe(Effect.flatMap((states) => resolveFiles(entries, states, workspaceId)))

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
				return yield* reject(404, `File ${unavailable} not found.`)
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
								? yield* reject(404, `${named} not found.`)
								: yield* missingBytes(source.artifact_id, { sha256 })
						}
						const copied = yield* stored(store.putBlob(id, sha256, body, size, reservation)).pipe(
							Effect.catchTags({
								ArtifactPurged: () => reject(404, `Artifact ${id} not found.`),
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
				ArtifactPurged: () => reject(404, `Artifact ${id} not found.`),
			}),
		)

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

	const capabilitiesOf = (
		id: ArtifactId,
		built: BuiltArtifactVersion,
		sources: ReadonlyMap<string, FileSource>,
	) =>
		Effect.gen(function* () {
			const declared = built.manifest.files.find((file) => file.path === ARTIFACT_DECLARATION_FILE)
			if (declared === undefined) {
				return ""
			}
			if (declared.size > MAX_ARTIFACT_DECLARATION_BYTES) {
				return yield* unusableDeclaration(
					`it is larger than ${MAX_ARTIFACT_DECLARATION_BYTES} bytes`,
				)
			}
			const inline = built.blobs.find((blob) => blob.sha256 === declared.sha256)?.bytes
			if (inline !== undefined) {
				return yield* declaredBy(inline)
			}
			if (declared.size === 0) {
				return yield* declaredBy(new Uint8Array())
			}
			const held = yield* stored(store.getBlob(id, declared.sha256))
			if (held !== null) {
				return yield* declaredBy(held)
			}
			const source = sources.get(declared.sha256)
			if (source === undefined) {
				return yield* reject(404, `Artifact ${id} not found.`)
			}
			if ("artifact_id" in source) {
				const copied = yield* stored(store.getBlob(source.artifact_id, declared.sha256))
				return copied === null
					? yield* missingBytes(source.artifact_id, { sha256: declared.sha256 })
					: yield* declaredBy(copied)
			}
			const sent = yield* fileStore
				.read(source.file_id, { offset: 0, length: declared.size })
				.pipe(
					Effect.catchTag("FileStoreError", (error) =>
						Effect.andThen(
							Effect.logError("File storage failed", error),
							reject(503, "File storage is unavailable. Retry the request."),
						),
					),
				)
			return sent === null
				? yield* reject(404, `File ${source.file_id} not found.`)
				: yield* declaredBy(sent)
		})

	return {
		build,
		loadFiles,
		fromFiles,
		copyIn,
		stage,
		keptIn,
		capabilitiesOf,
		loadManifest,
	}
})

export const ArtifactsLive = HttpApiBuilder.group(CheckfuApi, "artifacts", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const store = yield* ArtifactStore
		const database = Option.getOrUndefined(yield* Effect.serviceOption(ArtifactDatabase))
		const automationExecutor = Option.getOrUndefined(
			yield* Effect.serviceOption(AutomationRunExecutor),
		)
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		const links = yield* ArtifactLinks
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const publishArtifactEvent = (input: {
			readonly event_id?: string
			readonly event_type: WebhookPublicationEventType
			readonly resource_id: string
			readonly workspace_id: WorkspaceId
			readonly occurred_at: number
		}) =>
			Effect.gen(function* () {
				if (webhookEvents === undefined) {
					return
				}
				const eventId =
					input.event_id ??
					`evt_artifact_${input.resource_id}_${(yield* random.uuidV4()).slice(0, 8)}`
				yield* webhookEvents
					.publish({
						event_id: eventId,
						event_type: input.event_type,
						resource_type: "artifact",
						resource_id: input.resource_id,
						workspace_id: input.workspace_id,
						occurred_at: input.occurred_at,
					})
					.pipe(Effect.ignore)
			})
		const scheduleBackgroundPurge = (workspaceId: WorkspaceId, id: ArtifactId) => {
			const retryLoop = Effect.gen(function* () {
				const current = yield* tenants
					.forTenant(workspaceId)
					.getArtifactV2(id)
					.pipe(Effect.catchDefect(() => Effect.succeed(null)))
				if (current === null || current.status !== "deleted") {
					return
				}
				if (database !== undefined) {
					yield* database.erase(id).pipe(Effect.ignore)
				}
				yield* store
					.purge(id)
					.pipe(
						Effect.retry(
							Schedule.recurs(200).pipe(
								Schedule.addDelay(() => Effect.succeed("20 millis" as const)),
							),
						),
						Effect.ignore,
					)
			}).pipe(Effect.ignore)
			return Effect.gen(function* () {
				const fiber = yield* Effect.forkDetach(retryLoop)
				yield* retainInWorkerContext(Fiber.await(fiber).pipe(Effect.asVoid))
			})
		}
		const {
			requireActive,
			missingBytes,
			loadManifest,
			publicationOf,
			ownsVisibility,
			readVisibility,
			readArtifact,
			retrieve,
		} = yield* artifactReads

		const { build, fromFiles, copyIn, stage, keptIn, capabilitiesOf } = yield* artifactWrites
		const { artifactVersion, inspectSkill } = yield* makeArtifactInputs

		const publicationIdempotency = new Map<
			string,
			{ readonly fingerprint: string; readonly applied: boolean }
		>()

		const rememberPublicationClaim = (
			key: string,
			claim: { readonly fingerprint: string; readonly applied: boolean },
		) => {
			if (
				!publicationIdempotency.has(key) &&
				publicationIdempotency.size >= MAX_PUBLICATION_IDEMPOTENCY_ENTRIES
			) {
				const oldest = publicationIdempotency.keys().next().value
				if (oldest !== undefined) {
					publicationIdempotency.delete(oldest)
				}
			}
			publicationIdempotency.set(key, claim)
		}

		const checkPublicationIdempotency = (
			workspaceId: WorkspaceId,
			id: ArtifactId,
			idempotencyKey: string | undefined,
			request:
				| {
						readonly operation: "publish"
						readonly pinned_version: number
						readonly access: string
						readonly visibility?: ArtifactPublicationVisibility
						readonly if_current?: PublicationCondition
				  }
				| { readonly operation: "unpublish"; readonly if_current?: string },
		) =>
			Effect.gen(function* () {
				if (idempotencyKey === undefined) {
					return { key: undefined, fingerprint: undefined, replayed: false } as const
				}
				const key = `${workspaceId}:${id}:${idempotencyKey}`
				const fingerprint = yield* sha256Json(digest, request)
				const existing = publicationIdempotency.get(key)
				if (existing !== undefined) {
					if (existing.fingerprint !== fingerprint) {
						return yield* reusedKey
					}
					return { key, fingerprint, replayed: existing.applied } as const
				}
				rememberPublicationClaim(key, { fingerprint, applied: false })
				return { key, fingerprint, replayed: false } as const
			})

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
						capabilities: state.capabilities,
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
						capabilities: found.capabilities,
						made_from: found.made_from,
						updated_at: state.created_at,
					},
					manifest,
					null,
				)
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
						return yield* createdArtifact(id, existing)
					}
					const resolved = yield* startingFrom(
						payload.made_from,
						yield* fromFiles(payload.files ?? [], workspaceId),
						workspaceId,
					)
					const built = yield* build(resolved.files)
					const capabilities = yield* capabilitiesOf(id, built, resolved.sources)
					let reservation = 0
					if (existing === null || existing.status === "") {
						const reserved = yield* tenant.reserveArtifactV2({ id, workspace_id: workspaceId })
						if (reserved.status === "reserved") {
							reservation = reserved.reservation
							yield* stage(id, null, reservation)
							yield* copyIn(id, resolved, reservation)
							yield* stage(id, built, reservation)
						}
					}
					const created = yield* tenant.createArtifactV2({
						id,
						workspace_id: workspaceId,
						reservation,
						name: payload.name,
						manifest: built.manifest_hash,
						capabilities,
						made_from: resolved.made_from,
						creation_request: request,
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
							return yield* createdArtifact(id, created.artifact, built)
						}
						return yield* reusedKey
					}
					if (created.status !== "ok") {
						return yield* interrupted
					}
					yield* tenants.directory.registerArtifactDirectory(id, workspaceId)
					yield* tenant.recordListingRows([artifactListingRow(created.artifact, LISTED)], [])
					yield* publishArtifactEvent({
						event_id: `evt_artifact_${id}_${created.artifact.version}`,
						event_type: "artifact.created",
						resource_id: id,
						workspace_id: workspaceId,
						occurred_at: created.artifact.created_at,
					})
					if (automationExecutor !== undefined) {
						yield* automationExecutor.dispatchPlatformEvent({
							workspaceId,
							eventId: `evt_artifact_${id}_${created.artifact.version}`,
							eventType: "artifact.created",
							resourceId: id,
							resourceType: "artifact",
							occurredAt: created.artifact.created_at,
						})
					}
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
					const summaries = yield* Effect.forEach(page.data, (state) => {
						const artifactId = ArtifactId.make(state.id)
						return Effect.map(publicationOf(artifactId, state), (publication) =>
							artifactSummary(artifactId, state, publication),
						)
					})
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
			.handle("publish", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const id = params.artifact_id
					yield* requireActive(id, workspaceId)
					const visibility = payload.visibility
					const expected = payload.if_current
					if (
						!ownsVisibility &&
						(visibility !== undefined || expected?.publication?.visibility !== undefined)
					) {
						return yield* reject(
							400,
							"Set publication visibility through the host's site access controls.",
						)
					}
					const pinned_version =
						payload.version === undefined || payload.version === "latest" ? 0 : payload.version
					const access = payload.access ?? KEEP_ACCESS
					let condition: PublicationCondition | undefined
					if (expected !== undefined) {
						const publication = expected.publication
						if (publication === null) {
							condition = {
								head_version: expected.version,
								pinned_version: 0,
								token: "",
								access: KEEP_ACCESS,
								grant: "",
							}
						} else {
							const address = parsePublicationAddress(publication.address)
							const grant = encodeGrant(publication.grants)
							if (address?.artifactId !== id || grant === undefined) {
								return yield* reject(409, PUBLICATION_CONFLICT_MESSAGE)
							}
							condition = {
								head_version: expected.version,
								token: address.token,
								pinned_version: publication.version ?? 0,
								access: publication.access,
								grant,
								...(publication.visibility === undefined
									? {}
									: { visibility: publication.visibility }),
							}
						}
					}
					const precondition = condition === undefined ? {} : { if_current: condition }
					const setting = visibility === undefined ? {} : { visibility }
					const claim = yield* checkPublicationIdempotency(
						workspaceId,
						id,
						headers["idempotency-key"],
						{
							operation: "publish",
							pinned_version,
							access,
							...setting,
							...precondition,
						},
					)
					const state = yield* requireActive(id, workspaceId)
					if (claim.replayed) {
						return yield* readArtifact(id, state)
					}
					if (condition !== undefined) {
						const currentVisibility = yield* readVisibility(id, state)
						const matches =
							state.version === condition.head_version &&
							state.publication_token === condition.token &&
							state.pinned_version === condition.pinned_version &&
							state.public_access === condition.access &&
							state.public_grant === condition.grant &&
							(condition.visibility === undefined || condition.visibility === currentVisibility)
						if (!matches) {
							return yield* reject(409, PUBLICATION_CONFLICT_MESSAGE)
						}
					}
					const served = pinned_version === 0 ? state.version : pinned_version
					if (served > state.version) {
						return yield* reject(404, "Artifact version does not exist.")
					}
					const grant =
						access === "read" || access === "write"
							? (encodeGrant(
									grantAt(
										access,
										decodeCapabilities((yield* locateVersion(id, state, served)).capabilities),
									),
								) ?? "")
							: ""
					const published = yield* tenant.publishArtifactV2({
						id,
						token: yield* newPublicationToken(random),
						pinned_version,
						access: access === KEEP_ACCESS ? "keep" : access,
						grant: access === KEEP_ACCESS ? "keep" : grant,
						visibility: visibility === undefined ? "keep" : encodePublicationVisibility(visibility),
						condition:
							condition === undefined
								? { type: "any" }
								: condition.token === ""
									? { type: "unpublished" }
									: { type: "published", token: condition.token },
					})
					if (published.status === "not_found") {
						return yield* reject(404, `Artifact ${id} not found.`)
					}
					if (published.status === "version_not_found") {
						return yield* reject(404, "Artifact version does not exist.")
					}
					if (published.status === "publication_conflict") {
						return yield* reject(409, PUBLICATION_CONFLICT_MESSAGE)
					}
					if (published.status !== "ok") {
						return yield* reject(500, "Failed to publish artifact.")
					}
					if (claim.key !== undefined && claim.fingerprint !== undefined) {
						rememberPublicationClaim(claim.key, {
							fingerprint: claim.fingerprint,
							applied: true,
						})
					}
					yield* publishArtifactEvent({
						event_id: `evt_artifact_published_${id}_${published.artifact.published_at}`,
						event_type: "artifact.published",
						resource_id: id,
						workspace_id: workspaceId,
						occurred_at: published.artifact.updated_at,
					})
					return yield* readArtifact(id, published.artifact)
				}).pipe(handled),
			)
			.handle("unpublish", ({ params, query, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const id = params.artifact_id
					yield* requireActive(id, workspaceId)
					const expected = query.if_current
					const address = expected === undefined ? undefined : parsePublicationAddress(expected)
					if (
						expected !== undefined &&
						(address === undefined || address === null || address.artifactId !== id)
					) {
						return yield* reject(409, PUBLICATION_CONFLICT_MESSAGE)
					}
					const expectedToken =
						address === undefined || address === null ? undefined : address.token
					const condition = expectedToken === undefined ? {} : { if_current: expectedToken }
					const claim = yield* checkPublicationIdempotency(
						workspaceId,
						id,
						headers["idempotency-key"],
						{
							operation: "unpublish",
							...condition,
						},
					)
					const state = yield* requireActive(id, workspaceId)
					if (claim.replayed) {
						return yield* readArtifact(id, state)
					}
					if (expectedToken !== undefined && state.publication_token !== expectedToken) {
						return yield* reject(409, PUBLICATION_CONFLICT_MESSAGE)
					}
					const unpublished = yield* tenant.unpublishArtifactV2(id)
					if (unpublished.status !== "ok") {
						return yield* reject(404, `Artifact ${id} not found.`)
					}
					if (claim.key !== undefined && claim.fingerprint !== undefined) {
						rememberPublicationClaim(claim.key, {
							fingerprint: claim.fingerprint,
							applied: true,
						})
					}
					yield* publishArtifactEvent({
						event_id: `evt_artifact_unpublished_${id}_${unpublished.artifact.updated_at}`,
						event_type: "artifact.unpublished",
						resource_id: id,
						workspace_id: workspaceId,
						occurred_at: unpublished.artifact.updated_at,
					})
					return yield* readArtifact(id, unpublished.artifact)
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const id = params.artifact_id
					const state = yield* tenant.getArtifactV2(id)
					if (state === null || state.status === "" || state.workspace_id !== workspaceId) {
						return yield* reject(404, `Artifact ${id} not found.`)
					}
					let deleteAttempted = state.status === "deleted"
					let purged = false
					return yield* Effect.gen(function* () {
						if (state.status !== "deleted") {
							deleteAttempted = true
							const deleted = yield* tenant.deleteArtifactV2(id)
							if (deleted !== null) {
								yield* tenant.recordListingRows([artifactListingRow(deleted, DELETED)], [])
								yield* publishArtifactEvent({
									event_id: `evt_artifact_deleted_${id}_${deleted.updated_at}`,
									event_type: "artifact.deleted",
									resource_id: id,
									workspace_id: workspaceId,
									occurred_at: deleted.updated_at,
								})
							}
						}
						if (database !== undefined) {
							yield* database.erase(id).pipe(Effect.ignore)
						}
						yield* stored(store.purge(id))
						purged = true
						return { id, type: "artifact_deleted" as const }
					}).pipe(
						Effect.ensuring(
							Effect.suspend(() =>
								deleteAttempted && !purged ? scheduleBackgroundPurge(workspaceId, id) : Effect.void,
							),
						),
					)
				}).pipe(handled),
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
					const built = yield* build(resolved.files, yield* keptIn(id, sent, state.manifest))
					const capabilities = yield* capabilitiesOf(id, built, resolved.sources)
					yield* copyIn(id, resolved, null)
					yield* stage(id, built, null)
					const added = yield* tenant.addArtifactVersionV2({
						id,
						expected_version: payload.version,
						manifest: built.manifest_hash,
						capabilities,
						made_from: resolved.made_from,
						version_request: request,
						file_count: built.file_count,
						total_bytes: built.total_bytes,
					})
					if (added.status === "not_found") {
						return yield* reject(404, `Artifact ${id} not found.`)
					}
					if (added.status === "version_conflict") {
						const current = yield* tenant.getArtifactV2(id)
						if (
							current !== null &&
							current.status === "active" &&
							current.version === payload.version + 1 &&
							current.version_request === request
						) {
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
					yield* tenant.recordListingRows([artifactListingRow(added.artifact, LISTED)], [])
					yield* publishArtifactEvent({
						event_id: `evt_artifact_${id}_${added.artifact.version}`,
						event_type: "artifact.version_added",
						resource_id: id,
						workspace_id: workspaceId,
						occurred_at: added.artifact.updated_at,
					})
					if (automationExecutor !== undefined) {
						yield* automationExecutor.dispatchPlatformEvent({
							workspaceId,
							eventId: `evt_artifact_${id}_${added.artifact.version}`,
							eventType: "artifact.version_added",
							resourceId: id,
							resourceType: "artifact",
							occurredAt: added.artifact.updated_at,
						})
					}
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
			.handle("createLink", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.artifact_id
					const { version } = params
					if (version > (yield* requireActive(id, workspaceId)).version) {
						return yield* reject(404, `Artifact ${id} has no version ${version}.`)
					}
					const expiresAt =
						Math.floor((yield* Clock.currentTimeMillis) / 1000) +
						(payload.expires_in ?? DEFAULT_LINK_TTL_SECONDS)
					const access = payload.access ?? "view"
					const url = yield* links.mint({ artifactId: id, version, expiresAt, access })
					return {
						type: "artifact_link" as const,
						artifact_id: id,
						version,
						url,
						access,
						expires_at: DateTime.makeUnsafe(expiresAt * 1000),
					}
				}).pipe(handled),
			)
			.handleRaw("getFileContent", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.artifact_id
					const { manifest } = yield* loadVersion(id, params.version, workspaceId)
					const file = manifest.files.find((entry) => entry.path === query.file)
					if (file === undefined) {
						return yield* reject(
							404,
							`Artifact ${id} version ${params.version} has no file "${query.file}".`,
						)
					}
					const body =
						(yield* stored(store.blobStream(id, file.sha256))) ??
						(yield* missingBytes(id, { sha256: file.sha256 }))
					return HttpServerResponse.stream(body, {
						contentType: file.content_type,
						contentLength: file.size,
						headers: {
							"content-disposition": "attachment",
							"content-security-policy": "sandbox",
							"x-content-type-options": "nosniff",
						},
					})
				}).pipe(handled),
			)
			.handle("getFile", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.artifact_id
					const { manifest } = yield* loadVersion(id, params.version, workspaceId)
					const file = manifest.files.find((entry) => entry.path === query.file)
					if (file === undefined) {
						return yield* reject(
							404,
							`Artifact ${id} version ${params.version} has no file "${query.file}".`,
						)
					}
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
