import { DeleteFile } from "@checkfu/domain/File/DeleteFile.command"
import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import { listingSearchKey } from "@checkfu/domain/Listing/ListingStore"
import { MAX_FILE_BYTES, MAX_MULTIPART_FILE_BYTES } from "@checkfu/sdk/Limits"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { ArtifactContentType, DEFAULT_WORKSPACE_ID, FileName } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Multipart from "effect/http/Multipart"
import * as Mime from "effect/http/Mime"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { contentRange, matchesETag, requestedRange } from "../Content/ByteRange.ts"
import { FileStore, FileStoreError } from "../Files/FileStore.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
import { CheckfuApi, ERRORS, FileResource } from "./Api.ts"
import { fileResource } from "./FileResources.ts"
import { makeLister } from "./Listing.ts"
import { errorResponse, handled, idempotentId, randomId, reject, reusedKey } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const DEFAULT_CONTENT_TYPE = "application/octet-stream"

export const keyedFileId = (
	digest: Digest.Digest["Service"],
	idempotencyKey: string,
	workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
) =>
	Effect.map(
		idempotentId(digest, "file", [
			"upload",
			"file",
			"id",
			...(workspaceId === DEFAULT_WORKSPACE_ID ? [] : [workspaceId]),
			idempotencyKey,
		]),
		(id) => FileId.make(id.slice(0, "file_".length + 32)),
	)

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
		const files = yield* File
		const store = yield* FileStore
		const storeFile = yield* makeStoreFile
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const list = yield* makeLister

		const requireReady = (id: FileId, workspaceId: WorkspaceId) =>
			files.get(id).pipe(
				Effect.filterOrElse(
					(state) =>
						state.status === "ready" && !state.internal && state.workspace_id === workspaceId,
					() => reject(404, `File ${id} not found.`),
				),
			)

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
							? FileId.make(yield* randomId(random, "file"))
							: yield* keyedFileId(digest, idempotencyKey, workspaceId)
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
					const filename = listingSearchKey(query.filename ?? "")
					return yield* list(
						"file",
						{
							...query,
							workspace_id: workspaceId,
							...(filename === "" ? {} : { filename_contains: filename }),
						},
						(id) =>
							Effect.map(requireReady(FileId.make(id), workspaceId), (state) =>
								fileResource(FileId.make(id), state),
							),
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
					const state = yield* files.get(id)
					if (state.status === "" || state.internal || state.workspace_id !== workspaceId) {
						return yield* reject(404, `File ${id} not found.`)
					}
					if (state.status !== "deleted") {
						yield* files
							.send(new DeleteFile({ file_id: id }))
							.pipe(
								Effect.catchTag("FileNotFound", (refused) =>
									Effect.flatMap(files.get(id), (now) =>
										now.status === "deleted" ? Effect.void : Effect.fail(refused),
									),
								),
							)
					}
					yield* stored(store.purge(id))
					return { id, type: "file_deleted" as const }
				}).pipe(handled),
			)
	}),
)
