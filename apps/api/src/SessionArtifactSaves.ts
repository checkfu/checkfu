import { ArtifactId, encodeMadeFrom } from "@checkfu/domain/Artifact"
import { FileId } from "@checkfu/domain/File"
import { LISTED } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { ARTIFACT_MOUNT_ROOT, artifactsOf } from "@checkfu/domain/Session"
import { isApiErrorEnvelope } from "@checkfu/sdk/Errors"
import {
	ArtifactName,
	ArtifactPath,
	DEFAULT_WORKSPACE_ID,
	FileName,
	SessionId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Mime from "effect/http/Mime"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { fileUnderAnother } from "./Artifacts/ArtifactFiles.ts"
import { MAX_OLDER_COPIES, mergeArtifactChanges } from "./Artifacts/ArtifactMerge.ts"
import { ArtifactStore } from "./Artifacts/ArtifactStore.ts"
import { sessionFileId } from "./Files/OutputsSaverLive.ts"
import { makeStoreFile } from "./Files/StoreFile.ts"
import {
	artifactListingRow,
	artifactReads,
	artifactWrites,
	checkSourceArtifactPaths,
	resolveFiles,
	startedFrom,
} from "./Http/ArtifactsHandlers.ts"
import type { ResolvedFiles } from "./Http/ArtifactsHandlers.ts"
import { reject } from "./Http/HttpHelpers.ts"
import { ResourceInputError } from "./ResourceInputError.ts"
import { SessionClient } from "./Session/SessionClient.ts"
import { SessionResources } from "./SessionResources.ts"
import { TenantClient } from "./Tenant/TenantClient.ts"
import type { TenantArtifactRecord } from "./Tenant/TenantResourceStore.ts"
import { AutomationRunExecutor } from "./Workflow/AutomationRunExecutorService.ts"
import {
	isArtifactCaptureDirectory,
	MAX_TOOL_ARTIFACT_FILE_BYTES,
	MAX_TOOL_ARTIFACT_FILES,
	MAX_TOOL_ARTIFACT_TOTAL_BYTES,
	SessionArtifactToolCalls,
} from "./Workspace/SessionArtifactTool.ts"
import type {
	CheckedSessionArtifactSource,
	CheckedSessionArtifactUpdate,
	SavedSessionArtifact,
	SavedSessionFile,
} from "./Workspace/SessionArtifactTool.ts"

const DEFAULT_CONTENT_TYPE = "application/octet-stream"
const MAX_ATTEMPTS = 4
const FILE_COPIES = [0, 1, 2, 3] as const
const RETRY_PAUSE = "20 millis"
const ARTIFACT_FILE_COUNT = `An artifact holds 1 to ${MAX_TOOL_ARTIFACT_FILES} files.`
const ARTIFACT_SIZE_LIMITS = "The files exceed the artifact size limits."

const exceedsToolSizeLimits = (
	files: ReadonlyArray<{ readonly size: number }>,
	totalBytes: number,
) =>
	totalBytes > MAX_TOOL_ARTIFACT_TOTAL_BYTES ||
	files.some(({ size }) => size > MAX_TOOL_ARTIFACT_FILE_BYTES)

class SaveRetry extends Data.TaggedError("SaveRetry") {}

const retry = () => Effect.fail(new SaveRetry())

const SAVE_RETRIES = {
	while: Predicate.isTagged("SaveRetry"),
	times: MAX_ATTEMPTS - 1,
	schedule: Schedule.spaced(RETRY_PAUSE),
}

const unfinished = () => Effect.succeed(refused("Saving the artifact did not finish. Try again."))

const utf8Encoder = new TextEncoder()
const isArtifactPath = Schema.is(ArtifactPath)
const isArtifactName = Schema.is(ArtifactName)
const isFileName = Schema.is(FileName)
const isSessionId = Schema.is(SessionId)
const isFileId = Schema.is(FileId)
const isFileSave = Schema.is(SessionArtifactToolCalls.sessionFileSave.args)
const isArtifactSave = Schema.is(SessionArtifactToolCalls.sessionArtifactSave.args)
const isArtifactUpdateCheck = Schema.is(SessionArtifactToolCalls.sessionArtifactUpdateCheck.args)
const isArtifactUpdate = Schema.is(SessionArtifactToolCalls.sessionArtifactUpdate.args)
const isArtifactSourceCheck = Schema.is(SessionArtifactToolCalls.sessionArtifactSourceCheck.args)

const refused = (message: string) => ({ ok: false as const, message })

export const sessionArtifactId = (
	digest: Digest.Digest["Service"],
	sessionId: string,
	name: string,
): Effect.Effect<ArtifactId> =>
	Effect.map(
		digest.digestHex(
			Digest.sha256,
			utf8Encoder.encode(JSON.stringify(["session", "artifact", sessionId, name])),
		),
		(hash) => ArtifactId.make(`art_${hash.slice(0, 32)}`),
	)

const explained = <A, E, R>(what: string, sessionId: string, effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.catch((error) => {
			if (error instanceof ResourceInputError) {
				return Effect.succeed(refused(error.message))
			}
			if (isApiErrorEnvelope(error)) {
				return Effect.succeed(refused(error.error.message))
			}
			return Effect.andThen(
				Effect.logError(`${what} failed`, error),
				Effect.succeed(refused(`${what} failed; try again.`)),
			)
		}),
		Effect.annotateLogs({
			request_id: typeof sessionId === "string" ? `session-tool:${sessionId}` : "session-tool",
		}),
	)

export const SessionArtifactSaves = Effect.gen(function* () {
	const sessions = yield* SessionClient
	const tenants = yield* TenantClient
	const store = yield* ArtifactStore
	const digest = yield* Digest.Digest
	const storeFile = yield* makeStoreFile
	const { build, loadFiles, copyIn, stage } = yield* artifactWrites
	const { loadManifest, requireActive } = yield* artifactReads
	const resourcesOf = yield* SessionResources
	const automationExecutor = Option.getOrUndefined(
		yield* Effect.serviceOption(AutomationRunExecutor),
	)
	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))

	const workspaceOf = (sessionId: string): Effect.Effect<WorkspaceId> =>
		Effect.gen(function* () {
			const meta = yield* sessions
				.forSession(sessionId)
				.getMeta()
				.pipe(Effect.catchDefect(() => Effect.succeed(null)))
			if (meta !== null && meta.tenantId !== "") {
				return WorkspaceId.make(meta.tenantId)
			}
			const resolved = yield* tenants.resolveSessionWorkspace(sessionId)
			return WorkspaceId.make(resolved === "" ? DEFAULT_WORKSPACE_ID : resolved)
		})

	const stopped = (sessionId: string, turn: number) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(sessionId)
			const state = yield* stub.getState().pipe(Effect.catchDefect(() => Effect.succeed(null)))
			if (state === null) {
				return refused("The session has ended.")
			}
			const details = yield* stub.getDetails()
			if (details.deleted || details.archived || state.status === "terminated") {
				return refused("The session has ended.")
			}
			if (state.status !== "running" || state.turn !== turn || details.interrupted) {
				return refused("The turn is no longer running.")
			}
			return undefined
		})

	const sourceArtifact = (sessionId: string, madeFrom: string) =>
		Effect.gen(function* () {
			const source = artifactsOf(yield* resourcesOf(sessionId)).find(
				(mount) => mount.mount_path === madeFrom,
			)
			if (source === undefined) {
				return yield* reject(
					400,
					`${madeFrom} is not an artifact attached to this session. made_from takes the mount path of one, such as ${ARTIFACT_MOUNT_ROOT}/document.`,
				)
			}
			const id = ArtifactId.make(source.artifact_id)
			yield* requireActive(id)
			return { id, version: source.version, manifest: yield* loadManifest(id, source.manifest) }
		})

	const ownFiles = (
		sessionId: string,
		workspaceId: WorkspaceId,
		entries: ReadonlyArray<{ readonly path: string; readonly file_id: string }>,
	) =>
		Effect.gen(function* () {
			if (!entries.every((entry) => isArtifactPath(entry.path) && isFileId(entry.file_id))) {
				return yield* reject(400, "The artifact contains an invalid file entry.")
			}
			const wanted = entries.map((entry) => ({
				path: entry.path,
				file_id: FileId.make(entry.file_id),
			}))
			// This owner read establishes provenance and liveness together. The copy still checks the bytes.
			const states = yield* loadFiles(
				wanted.map(({ file_id }) => file_id),
				workspaceId,
			)
			const foreign = wanted.find(({ path, file_id }) => {
				const file = states.get(file_id)
				return (
					file === null ||
					file === undefined ||
					file.origin_session_id !== sessionId ||
					file.origin_path !== path
				)
			})
			if (foreign !== undefined) {
				return yield* reject(400, `${foreign.path} is not a file this session saved.`)
			}
			return yield* resolveFiles(wanted, states, workspaceId)
		})

	const announce = (
		eventType: "artifact.created" | "artifact.version_added",
		artifact: TenantArtifactRecord,
		at: number,
		sessionId: SessionId,
	) =>
		Effect.gen(function* () {
			const workspaceId = WorkspaceId.make(artifact.workspace_id)
			const eventId = `evt_artifact_${artifact.id}_${artifact.version}`
			yield* tenants
				.forTenant(workspaceId)
				.recordListingRows([artifactListingRow(artifact, LISTED)], [])
			if (webhookEvents !== undefined) {
				yield* webhookEvents
					.publish({
						event_id: eventId,
						event_type: eventType,
						resource_type: "artifact",
						resource_id: artifact.id,
						workspace_id: workspaceId,
						occurred_at: at,
					})
					.pipe(Effect.ignore)
			}
			if (automationExecutor !== undefined) {
				yield* automationExecutor.dispatchPlatformEvent({
					workspaceId,
					eventId,
					eventType,
					resourceId: artifact.id,
					resourceType: "artifact",
					occurredAt: at,
					originSessionId: sessionId,
				})
			}
		})

	const mergedUpdate = <
		File extends { readonly path: string; readonly sha256: string; readonly size: number },
	>(
		sessionId: string,
		workspaceId: WorkspaceId,
		saveTo: string,
		files: ReadonlyArray<File>,
		remove: ReadonlyArray<string>,
	) =>
		Effect.gen(function* () {
			const mount = artifactsOf(yield* resourcesOf(sessionId)).find(
				(artifact) => artifact.mount_path === saveTo,
			)
			if (mount === undefined) {
				return yield* reject(
					400,
					`${saveTo} is not an artifact attached to this session. save_to takes the mount path of one, such as ${ARTIFACT_MOUNT_ROOT}/notes.`,
				)
			}
			if (mount.access !== "read_write") {
				return yield* reject(
					403,
					`${saveTo} is mounted read-only. Save the files as an artifact of this session with name instead. To save to it, it has to be mounted with access read_write in a new session.`,
				)
			}
			const id = ArtifactId.make(mount.artifact_id)
			const current = yield* requireActive(id, workspaceId)
			const base = yield* loadManifest(id, mount.manifest)
			const newest =
				current.manifest === mount.manifest ? base : yield* loadManifest(id, current.manifest)
			const merged = mergeArtifactChanges(
				{ base: base.files, current: newest.files, older: mount.older_copies ?? [] },
				{ files, remove },
			)
			const unheld = merged.older.slice(MAX_OLDER_COPIES)
			if (unheld.length > 0) {
				return yield* reject(
					409,
					`Nothing was saved. Other sessions replaced or removed more copies of files in ${saveTo} than this session can remember, ${MAX_OLDER_COPIES}, so it could put an old one back: ${[...new Set(unheld.map(({ path }) => path))].join(", ")}. To go on, mount the artifact in a new session.`,
				)
			}
			if (merged.conflicts.length > 0) {
				return yield* reject(
					409,
					`Nothing was saved. The artifact is now at version ${current.version}, and these files changed there after version ${mount.version}, which this session started from: ${merged.conflicts.join(", ")}. Move them out of the directory and out of remove, then save again. That mounts the newest files at ${saveTo}, where you can read the other changes and add yours.`,
				)
			}
			const all = [...merged.kept, ...merged.changed]
			if (all.length === 0 || all.length > MAX_TOOL_ARTIFACT_FILES) {
				return yield* reject(400, ARTIFACT_FILE_COUNT)
			}
			const nested = fileUnderAnother(new Set(all.map(({ path }) => path)))
			if (nested !== undefined) {
				return yield* reject(400, nested)
			}
			if (
				exceedsToolSizeLimits(
					all,
					all.reduce((total, { size }) => total + size, 0),
				)
			) {
				return yield* reject(400, ARTIFACT_SIZE_LIMITS)
			}
			return { mount, id, current, files: all, merged }
		})

	const moveMount = (
		sessionId: string,
		mountId: string,
		to: Pick<ReturnType<typeof artifactsOf>[number], "version" | "manifest" | "older_copies">,
	) =>
		Effect.gen(function* () {
			const resources = yield* resourcesOf(sessionId)
			yield* sessions.forSession(sessionId).patchDetails({
				resources_json: JSON.stringify(
					resources.map((resource) =>
						resource.id === mountId ? { ...resource, ...to } : resource,
					),
				),
			})
		})

	return {
		sessionArtifactUpdateCheck: (
			...args: typeof SessionArtifactToolCalls.sessionArtifactUpdateCheck.args.Type
		): Effect.Effect<CheckedSessionArtifactUpdate> =>
			explained(
				"Checking the mounted artifact",
				args[0],
				Effect.gen(function* () {
					const [sessionId, turn, saveTo, files, remove] = args
					if (
						!isArtifactUpdateCheck(args) ||
						!isSessionId(sessionId) ||
						!files.every(({ path }) => isArtifactPath(path)) ||
						!remove.every(isArtifactPath)
					) {
						return refused("Invalid session artifact update check.")
					}
					const ended = yield* stopped(sessionId, turn)
					if (ended !== undefined) {
						return ended
					}
					const { merged } = yield* mergedUpdate(
						sessionId,
						yield* workspaceOf(sessionId),
						saveTo,
						files,
						remove,
					)
					return {
						ok: true as const,
						changed: merged.changed.map(({ path }) => path),
						outdated: merged.outdated,
					}
				}),
			),

		sessionArtifactUpdate: (
			...args: typeof SessionArtifactToolCalls.sessionArtifactUpdate.args.Type
		): Effect.Effect<SavedSessionArtifact> =>
			explained(
				"Saving the artifact",
				args[0],
				Effect.gen(function* () {
					const [sessionId, turn, saveTo, entries, remove] = args
					if (!isArtifactUpdate(args) || !isSessionId(sessionId) || !remove.every(isArtifactPath)) {
						return refused("Invalid session artifact update.")
					}
					const workspaceId = yield* workspaceOf(sessionId)
					const own = yield* ownFiles(sessionId, workspaceId, entries)
					const files = own.files.flatMap((file) =>
						"sha256" in file && file.size !== undefined ? [{ ...file, size: file.size }] : [],
					)
					const attempt = Effect.gen(function* () {
						const before = yield* stopped(sessionId, turn)
						if (before !== undefined) {
							return before
						}
						// Each try merges again, so a version another session adds in between is kept.
						const update = yield* mergedUpdate(sessionId, workspaceId, saveTo, files, remove)
						const { mount, id, current } = update
						const built = yield* build(update.files)
						const saved = (version: number, changed: boolean) =>
							Effect.as(
								moveMount(sessionId, mount.id, {
									version,
									manifest: built.manifest_hash,
									older_copies: update.merged.older,
								}),
								{
									ok: true as const,
									artifact_id: id,
									version,
									file_count: built.file_count,
									changed,
								},
							)
						if (built.manifest_hash === current.manifest) {
							return yield* saved(current.version, false)
						}
						yield* copyIn(id, own, null)
						yield* stage(id, built, null)
						const ended = yield* stopped(sessionId, turn)
						if (ended !== undefined) {
							return ended
						}
						const added = yield* tenants.forTenant(workspaceId).addArtifactVersionV2({
							id,
							expected_version: current.version,
							manifest: built.manifest_hash,
							capabilities: "",
							made_from: "",
							version_request: "",
							file_count: built.file_count,
							total_bytes: built.total_bytes,
						})
						if (added.status !== "ok") {
							return yield* retry()
						}
						yield* announce(
							"artifact.version_added",
							added.artifact,
							added.artifact.updated_at,
							sessionId,
						)
						return yield* saved(added.artifact.version, true)
					}).pipe(Effect.catchTag("ArtifactReservationStale", retry))

					return yield* attempt.pipe(
						Effect.retry(SAVE_RETRIES),
						Effect.catchTag("SaveRetry", unfinished),
					)
				}),
			),

		sessionArtifactSourceCheck: (
			...args: typeof SessionArtifactToolCalls.sessionArtifactSourceCheck.args.Type
		): Effect.Effect<CheckedSessionArtifactSource> =>
			explained(
				"Checking the source artifact",
				args[0],
				Effect.gen(function* () {
					const [sessionId, turn, madeFrom, paths] = args
					if (
						!isArtifactSourceCheck(args) ||
						!isSessionId(sessionId) ||
						madeFrom === "" ||
						!paths.every(isArtifactPath)
					) {
						return refused("Invalid session artifact source check.")
					}
					const ended = yield* stopped(sessionId, turn)
					if (ended !== undefined) {
						return ended
					}
					const source = yield* sourceArtifact(sessionId, madeFrom)
					yield* checkSourceArtifactPaths(source.id, source.manifest, paths)
					const inherited = source.manifest.files
					if (inherited.length + paths.length > MAX_TOOL_ARTIFACT_FILES) {
						return refused(ARTIFACT_FILE_COUNT)
					}
					const conflict = fileUnderAnother(
						new Set([...inherited.map(({ path }) => path), ...paths]),
					)
					if (conflict !== undefined) {
						return refused(conflict)
					}
					const inheritedBytes = inherited.reduce((total, { size }) => total + size, 0)
					return exceedsToolSizeLimits(inherited, inheritedBytes)
						? refused(ARTIFACT_SIZE_LIMITS)
						: { ok: true as const }
				}),
			),

		sessionFileSave: (
			...args: typeof SessionArtifactToolCalls.sessionFileSave.args.Type
		): Effect.Effect<SavedSessionFile> =>
			explained(
				"Saving the file",
				args[0],
				Effect.gen(function* () {
					const [sessionId, turn, capturePath, bytes] = args
					if (!isFileSave(args) || !isSessionId(sessionId)) {
						return refused("Invalid session file save.")
					}
					const { directory, path } = capturePath
					if (!isArtifactCaptureDirectory(directory)) {
						return refused("Choose a directory under /workspace or /mnt/session/outputs.")
					}
					if (bytes.byteLength > MAX_TOOL_ARTIFACT_FILE_BYTES) {
						return refused("The file exceeds the artifact file size limit.")
					}
					const filename = path.slice(path.lastIndexOf("/") + 1)
					if (!isArtifactPath(path) || !isFileName(filename)) {
						return refused(`${JSON.stringify(path)} is not a path an artifact can hold.`)
					}
					const sha256 = yield* digest.digestHex(Digest.sha256, bytes)
					const save = (hash: string) =>
						Effect.gen(function* () {
							const id = yield* sessionFileId(
								digest,
								sessionId,
								{ type: "artifact-tool", directory, path },
								hash,
							)
							const ended = yield* stopped(sessionId, turn)
							if (ended !== undefined) {
								return Option.some(ended)
							}
							const confirmTurn = stopped(sessionId, turn).pipe(
								Effect.flatMap((ended) =>
									ended === undefined
										? Effect.void
										: Effect.fail({ _tag: "ArtifactSaveStopped" as const, ended }),
								),
							)
							const workspaceId = yield* workspaceOf(sessionId)
							const outcome = yield* storeFile(
								{
									id,
									workspace_id: workspaceId,
									filename,
									content_type: Option.getOrElse(
										Mime.getType(`./${path}`),
										() => DEFAULT_CONTENT_TYPE,
									),
									origin: { session_id: sessionId, turn, path },
									body: Stream.make(bytes),
									size: bytes.byteLength,
								},
								{ beforeCommit: confirmTurn, contentAddressed: true },
							).pipe(Effect.catchTag("ArtifactSaveStopped", ({ ended }) => Effect.succeed(ended)))
							if ("ok" in outcome) {
								return Option.some(outcome)
							}
							if (outcome._tag === "Taken") {
								return Option.none()
							}
							return Option.some(
								outcome._tag === "Stored"
									? { ok: true as const, file_id: id }
									: refused(`Saving ${path} took too long; try again.`),
							)
						})
					for (const copy of FILE_COPIES) {
						const outcome = yield* save(copy === 0 ? sha256 : `${sha256}:turn:${turn}:${copy}`)
						if (Option.isSome(outcome)) {
							return outcome.value
						}
					}
					return refused(`${path} keeps being deleted after it is saved.`)
				}),
			),

		sessionArtifactSave: (
			...args: typeof SessionArtifactToolCalls.sessionArtifactSave.args.Type
		): Effect.Effect<SavedSessionArtifact> =>
			explained(
				"Saving the artifact",
				args[0],
				Effect.gen(function* () {
					const [sessionId, turn, name, entries, madeFrom] = args
					if (!isArtifactSave(args) || !isSessionId(sessionId)) {
						return refused("Invalid session artifact save.")
					}
					if (
						(entries.length === 0 && madeFrom === "") ||
						entries.length > MAX_TOOL_ARTIFACT_FILES
					) {
						return refused(ARTIFACT_FILE_COUNT)
					}
					if (!isArtifactName(name)) {
						return refused("The artifact needs a name of 1 to 256 characters.")
					}
					const ended = yield* stopped(sessionId, turn)
					if (ended !== undefined) {
						return ended
					}
					const workspaceId = yield* workspaceOf(sessionId)
					const tenant = tenants.forTenant(workspaceId)
					const id = yield* sessionArtifactId(digest, sessionId, name)
					const own = yield* ownFiles(sessionId, workspaceId, entries)
					let resolved: ResolvedFiles = own
					let made_from = ""
					if (madeFrom !== "") {
						const source = yield* sourceArtifact(sessionId, madeFrom)
						resolved = yield* startedFrom(source.id, source.manifest, own)
						made_from = encodeMadeFrom({ artifact_id: source.id, version: source.version })
					}
					if (resolved.files.length > MAX_TOOL_ARTIFACT_FILES) {
						return refused(ARTIFACT_FILE_COUNT)
					}
					const built = yield* build(resolved.files)
					if (exceedsToolSizeLimits(built.manifest.files, built.total_bytes)) {
						return refused(ARTIFACT_SIZE_LIMITS)
					}
					const saved = (version: number, changed: boolean) => ({
						ok: true as const,
						artifact_id: id,
						version,
						file_count: built.file_count,
						changed,
					})
					const deleted = refused(`The artifact named ${JSON.stringify(name)} was deleted.`)

					const attempt = Effect.gen(function* () {
						const before = yield* stopped(sessionId, turn)
						if (before !== undefined) {
							return before
						}
						const state = yield* tenant.getArtifactV2(id)
						if (state !== null && state.status === "deleted") {
							return deleted
						}
						if (state !== null && state.status === "active") {
							if (state.manifest === built.manifest_hash && state.made_from === made_from) {
								return saved(state.version, false)
							}
							yield* copyIn(id, resolved, null)
							yield* stage(id, built, null)
							const ended = yield* stopped(sessionId, turn)
							if (ended !== undefined) {
								return ended
							}
							const added = yield* tenant.addArtifactVersionV2({
								id,
								expected_version: state.version,
								manifest: built.manifest_hash,
								capabilities: "",
								made_from,
								version_request: "",
								file_count: built.file_count,
								total_bytes: built.total_bytes,
							})
							if (added.status !== "ok") {
								return yield* retry()
							}
							yield* announce(
								"artifact.version_added",
								added.artifact,
								added.artifact.updated_at,
								sessionId,
							)
							return saved(added.artifact.version, true)
						}
						let reservation = state?.open_reservation ?? 0
						if (reservation === 0) {
							const reserved = yield* tenant.reserveArtifactV2({
								id,
								workspace_id: workspaceId,
							})
							if (reserved.status === "erasing") {
								return deleted
							}
							if (reserved.status === "already_exists") {
								return yield* retry()
							}
							reservation = reserved.reservation
						}
						const releaseReservation = Effect.gen(function* () {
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
						const ended = yield* Effect.gen(function* () {
							yield* stage(id, null, reservation)
							yield* copyIn(id, resolved, reservation)
							yield* stage(id, built, reservation)
							return yield* stopped(sessionId, turn)
						}).pipe(Effect.onError(() => releaseReservation))
						if (ended !== undefined) {
							yield* releaseReservation
							return ended
						}
						// A cut after the create leaves a record that a retry finds complete, so its row comes first.
						const created = yield* tenants.directory
							.registerArtifactDirectory(id, workspaceId)
							.pipe(
								Effect.andThen(
									tenant.createArtifactV2({
										id,
										workspace_id: workspaceId,
										reservation,
										name,
										manifest: built.manifest_hash,
										capabilities: "",
										made_from,
										creation_request: "",
										file_count: built.file_count,
										total_bytes: built.total_bytes,
									}),
								),
								Effect.onError(() => releaseReservation),
							)
						if (created.status !== "ok") {
							return yield* retry()
						}
						yield* announce(
							"artifact.created",
							created.artifact,
							created.artifact.created_at,
							sessionId,
						)
						return saved(created.artifact.version, true)
					}).pipe(Effect.catchTag("ArtifactReservationStale", retry))

					return yield* attempt.pipe(
						Effect.retry(SAVE_RETRIES),
						Effect.catchTag("SaveRetry", unfinished),
					)
				}),
			),
	}
})
