import { FileId } from "@checkfu/domain/File"
import { DELETED } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { MAX_FILE_BYTES, MAX_MULTIPART_FILE_BYTES } from "@checkfu/sdk/Limits"
import { ArtifactContentType, FileName } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Mime from "effect/http/Mime"
import * as Multipart from "effect/http/Multipart"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { retainInWorkerContext } from "../CloudflareWaitUntil.ts"
import { contentRange, matchesETag, requestedRange } from "../Files/ByteRange.ts"
import { FileCleanup } from "../Files/FileBytesLive.ts"
import { FileStore, FileStoreError } from "../Files/FileStore.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantStub } from "../Tenant/TenantClient.ts"
import type { TenantFileRecord, TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import { AutomationRunExecutor } from "../Workflow/AutomationRunExecutorService.ts"
import { CheckfuApi, ERRORS, FileResource } from "./Api.ts"
import { fileResource } from "./FileResources.ts"
import { errorResponse, handled, reject, reusedKey } from "./HttpHelpers.ts"
import { listPage } from "./Listing.ts"
import { keyedWorkspaceCreationId, randomCreationId } from "./ResourceCreation.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const DEFAULT_CONTENT_TYPE = "application/octet-stream"

const stored = <A, E extends { readonly _tag: string }, R>(
	effect: Effect.Effect<A, E | FileStoreError, R>,
) =>
	effect.pipe(
		Effect.catchTag("FileStoreError", (error) =>
			Effect.andThen(
				Effect.logError("File storage failed", error),
				reject(503, "File storage is unavailable. Retry the request."),
			),
		),
	)

const encodeFile = Schema.encodeEffect(FileResource)
const isUploadTooLarge = Schema.is(ERRORS[413])

const attachmentNamed = (filename: string) =>
	`attachment; filename*=UTF-8''${encodeURIComponent(filename)
		.replaceAll("'", "%27")
		.replaceAll("(", "%28")
		.replaceAll(")", "%29")
		.replaceAll("*", "%2A")}`

const fileDeletedListingRow = (
	id: string,
	workspaceId: string,
	deletedAt: number,
): TenantListingUpsertRow => ({
	kind: "file",
	id,
	workspace_id: workspaceId,
	created_at: deletedAt,
	agent_id: null,
	status: DELETED,
	resource_created_at: null,
	resource_name_search: null,
	resource_name_version: null,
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

const rawUpload = Effect.fnUntraced(function* (
	request: HttpServerRequest.HttpServerRequest,
	query: { readonly filename?: string; readonly content_type?: string },
) {
	const size = Number(request.headers["content-length"] ?? Number.NaN)
	if (!Number.isSafeInteger(size) || size < 0) {
		return yield* reject(400, "Send the upload with a Content-Length header.")
	}
	if (size > MAX_FILE_BYTES) {
		return yield* reject(413, `A file may be at most ${MAX_FILE_BYTES} bytes.`)
	}
	if (query.filename === undefined) {
		return yield* reject(400, "A raw upload requires a filename.")
	}
	let received = 0
	return {
		filename: query.filename,
		content_type:
			query.content_type ??
			Option.getOrElse(Mime.getType(`./${query.filename}`), () => DEFAULT_CONTENT_TYPE),
		size,
		body: request.stream.pipe(
			Stream.takeUntil((chunk) => {
				received += chunk.byteLength
				return received > size
			}),
			Stream.mapError((cause) => new FileStoreError({ cause })),
		),
	}
})

const multipartLimits = Multipart.limitsServices({
	maxParts: 2,
	maxFieldSize: 1024,
	maxFileSize: MAX_MULTIPART_FILE_BYTES,
	maxTotalSize: MAX_MULTIPART_FILE_BYTES + 16 * 1024,
})
const readFileName = Schema.decodeUnknownEffect(FileName)
const readContentType = Schema.decodeUnknownEffect(ArtifactContentType)

const multipartUpload = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
	let file:
		| {
				readonly filename: string
				readonly content_type: string
				readonly size: number
				readonly body: Stream.Stream<Uint8Array>
		  }
		| undefined
	yield* request.multipartStream.pipe(
		Stream.runForEach(
			Effect.fnUntraced(function* (part) {
				if (file !== undefined || part._tag !== "File" || part.key !== "file") {
					return yield* reject(400, "Send one multipart file part named file.")
				}
				const filename = yield* readFileName(part.name).pipe(
					Effect.catch(() => reject(400, "Use a valid name for the uploaded file.")),
				)
				const contentType = yield* readContentType(part.contentType).pipe(
					Effect.catch(() => reject(400, "Use a valid media type for the uploaded file.")),
				)
				const bytes = yield* part.contentEffect
				file = {
					filename,
					content_type: contentType,
					size: bytes.byteLength,
					body: Stream.succeed(bytes),
				}
			}),
		),
		Effect.provide(multipartLimits),
		Effect.catchTag(
			"MultipartError",
			Effect.fnUntraced(function* ({ reason }) {
				if (reason._tag === "Parse") {
					return yield* reject(400, "The multipart upload could not be parsed.")
				}
				if (reason._tag === "InternalError") {
					return yield* reject(503, "The multipart upload could not be read. Retry the request.")
				}
				return yield* reject(
					413,
					`A multipart upload may contain one file of at most ${MAX_MULTIPART_FILE_BYTES} bytes.`,
				)
			}),
		),
	)
	return file ?? (yield* reject(400, "Send one multipart file part named file."))
})

export const FilesLive = HttpApiBuilder.group(CheckfuApi, "files", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const store = yield* FileStore
		const storeFile = yield* makeStoreFile
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		const automationExecutor = Option.getOrUndefined(
			yield* Effect.serviceOption(AutomationRunExecutor),
		)

		const publishDeleted = (id: string, workspaceId: WorkspaceId, occurredAt: number) =>
			Effect.gen(function* () {
				const eventId = `evt_file_${id}_deleted`
				if (webhookEvents !== undefined) {
					yield* webhookEvents
						.publish({
							event_id: eventId,
							event_type: "file.deleted",
							resource_type: "file",
							resource_id: id,
							workspace_id: workspaceId,
							occurred_at: occurredAt,
						})
						.pipe(Effect.ignore)
				}
				if (automationExecutor !== undefined) {
					yield* automationExecutor.dispatchPlatformEvent({
						workspaceId,
						eventId,
						eventType: "file.deleted",
						resourceId: id,
						resourceType: "file",
						occurredAt,
					})
				}
			})

		const scheduleBackgroundPurge = (workspaceId: WorkspaceId, id: string) => {
			const retryLoop = Effect.gen(function* () {
				const current = yield* tenants
					.forTenant(workspaceId)
					.getFile(id)
					.pipe(Effect.catchDefect(() => Effect.succeed(null)))
				if (current === null || current.status !== "deleted") {
					return
				}
				yield* FileCleanup.purge(store, id).pipe(
					Effect.retry(
						Schedule.recurs(200).pipe(
							Schedule.addDelay(() => Effect.succeed("20 millis" as const)),
						),
					),
					Effect.catchTag("FileStoreError", (error) =>
						Effect.logError("File bytes purge failed after retries", { file_id: id, error }),
					),
				)
			}).pipe(Effect.ignore)
			return Effect.gen(function* () {
				const fiber = yield* Effect.forkDetach(retryLoop)
				yield* retainInWorkerContext(Fiber.await(fiber).pipe(Effect.asVoid))
			})
		}

		const purgeWithRetry = (workspaceId: WorkspaceId, id: string) =>
			FileCleanup.purge(store, id).pipe(
				Effect.catchTag("FileStoreError", (error) =>
					Effect.andThen(
						Effect.logError("File bytes purge failed; scheduling retry", { file_id: id, error }),
						scheduleBackgroundPurge(workspaceId, id),
					),
				),
			)

		const expireFile = (tenant: TenantStub, record: TenantFileRecord, workspaceId: WorkspaceId) => {
			let deleteAttempted = false
			let purgeHandled = false
			return Effect.gen(function* () {
				deleteAttempted = true
				const deleted = yield* tenant.deleteFile(record.id)
				const deletedAt = deleted?.updated_at ?? record.updated_at
				if (!record.internal) {
					yield* tenant.recordListingRows(
						[fileDeletedListingRow(record.id, workspaceId, deletedAt)],
						[],
					)
					yield* publishDeleted(record.id, workspaceId, deletedAt)
				}
				yield* purgeWithRetry(workspaceId, record.id)
				purgeHandled = true
			}).pipe(
				Effect.ensuring(
					Effect.suspend(() =>
						deleteAttempted && !purgeHandled
							? scheduleBackgroundPurge(workspaceId, record.id)
							: Effect.void,
					),
				),
			)
		}

		const requireReady = (id: FileId, workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(workspaceId)
				const state = yield* tenant.getFile(id)
				if (
					state === null ||
					state.status !== "ready" ||
					state.internal ||
					state.workspace_id !== workspaceId
				) {
					return yield* reject(404, `File ${id} not found.`, { resource_id: id })
				}
				if (state.expires_at !== null) {
					const now = yield* Clock.currentTimeMillis
					if (state.expires_at <= now) {
						yield* expireFile(tenant, state, workspaceId)
						return yield* reject(404, `File ${id} not found.`, { resource_id: id })
					}
				}
				return state
			})

		return handlers
			.handleRaw("upload", ({ query, headers, request }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const mediaType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase()
					const upload =
						mediaType === "multipart/form-data"
							? yield* multipartUpload(request)
							: yield* rawUpload(request, query)
					const idempotencyKey = headers["idempotency-key"]
					const id =
						idempotencyKey === undefined
							? FileId.make(yield* randomCreationId(random, "file"))
							: FileId.make(
									yield* keyedWorkspaceCreationId(digest, "file", idempotencyKey, workspaceId),
								)
					const outcome = yield* stored(
						storeFile({
							id,
							workspace_id: workspaceId,
							origin: null,
							...upload,
							expires_in_seconds: query.expires_in_seconds ?? 0,
						}),
					)
					if (outcome._tag === "Taken") {
						return yield* reusedKey
					}
					if (outcome._tag === "Busy") {
						return yield* reject(503, "The upload took too long; retry the request.")
					}
					if (outcome._tag === "SizeMismatch") {
						return yield* reject(
							400,
							`The body was ${outcome.received} bytes, not the ${outcome.declared} its Content-Length declared.`,
						)
					}
					const { state } = outcome
					return HttpServerResponse.jsonUnsafe(
						yield* Effect.orDie(encodeFile(fileResource(id, state))),
						{ status: 201 },
					)
				}).pipe(Effect.catchIf(isUploadTooLarge, errorResponse), handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const expired = yield* tenant.listExpiredFiles(100)
					for (const item of expired) {
						if (item.workspace_id === workspaceId) {
							yield* expireFile(tenant, item, workspaceId)
						}
					}
					const filename = query.filename?.trim() ?? ""
					const page = yield* tenant.listFiles({
						workspace_id: workspaceId,
						include_internal: false,
						...(query.session_id === undefined ? {} : { session_id: query.session_id }),
						...(filename === "" ? {} : { filename_contains: filename }),
						order: query.order ?? "desc",
						...(query.page === undefined ? {} : { cursor: query.page }),
						...(query.limit === undefined ? {} : { limit: query.limit }),
					})
					return listPage(
						page.data.map((record) => fileResource(FileId.make(record.id), record)),
						page.next_cursor,
					)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					return yield* Effect.map(requireReady(params.file_id, workspaceId), (state) =>
						fileResource(params.file_id, state),
					)
				}).pipe(handled),
			)
			.handleRaw("content", ({ params, request }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.file_id
					const state = yield* requireReady(id, workspaceId)
					const etag = `"${state.sha256}"`
					const headers = {
						"content-disposition": attachmentNamed(state.filename),
						"content-security-policy": "sandbox",
						"x-content-type-options": "nosniff",
						"accept-ranges": "bytes",
						etag,
					}
					if (matchesETag(request.headers["if-none-match"], etag)) {
						return HttpServerResponse.empty({ status: 304, headers })
					}
					if (request.method === "HEAD") {
						return HttpServerResponse.empty({
							status: 200,
							headers: {
								...headers,
								"content-type": state.content_type,
								"content-length": String(state.size),
							},
						})
					}
					const range = requestedRange(
						request.headers.range,
						request.headers["if-range"],
						etag,
						state.size,
					)
					if (range === "unsatisfiable") {
						return HttpServerResponse.empty({
							status: 416,
							headers: { ...headers, "content-range": `bytes */${state.size}` },
						})
					}
					const body = yield* stored(store.content(id, range))
					if (body === null) {
						yield* requireReady(id, workspaceId)
						yield* Effect.logError("File bytes are missing", { file_id: id })
						return yield* reject(500, "Failed to load the file.")
					}
					return HttpServerResponse.stream(body, {
						status: range === undefined ? 200 : 206,
						contentType: state.content_type,
						contentLength: range?.length ?? state.size,
						headers:
							range === undefined
								? headers
								: { ...headers, "content-range": contentRange(range, state.size) },
					})
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.file_id
					const tenant = tenants.forTenant(workspaceId)
					const state = yield* tenant.getFile(id)
					if (
						state === null ||
						state.status === "" ||
						state.internal ||
						state.workspace_id !== workspaceId
					) {
						return yield* reject(404, `File ${id} not found.`, { resource_id: id })
					}
					let deleteAttempted = state.status === "deleted"
					let purgeHandled = false
					return yield* Effect.gen(function* () {
						if (state.status !== "deleted") {
							deleteAttempted = true
							const deleted = yield* tenant.deleteFile(id)
							const deletedAt = deleted?.updated_at ?? state.updated_at
							yield* tenant.recordListingRows(
								[fileDeletedListingRow(id, workspaceId, deletedAt)],
								[],
							)
							yield* publishDeleted(id, workspaceId, deletedAt)
						}
						yield* purgeWithRetry(workspaceId, id)
						purgeHandled = true
						return { id, type: "file_deleted" as const }
					}).pipe(
						Effect.ensuring(
							Effect.suspend(() =>
								deleteAttempted && !purgeHandled
									? scheduleBackgroundPurge(workspaceId, id)
									: Effect.void,
							),
						),
					)
				}).pipe(handled),
			)
	}),
)
