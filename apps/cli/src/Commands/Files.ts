import { decodeFileContentResponse } from "@checkfu/sdk/FileTransfer"
import {
	MAX_FILE_NAME_LENGTH,
	MAX_FILE_LIFETIME_SECONDS,
	MAX_MULTIPART_FILE_BYTES,
	MAX_PART_UPLOAD_FILE_BYTES,
	MIN_FILE_LIFETIME_SECONDS,
} from "@checkfu/sdk/Limits"
import { ArtifactContentType, FileId, FileName } from "@checkfu/sdk/Schemas"
import { streamResponseBody } from "@checkfu/sdk/Transport"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { createHash } from "node:crypto"
import { formatClientError, isTransientClientError, usageError } from "../Errors.ts"
import { ensureIdempotencyKeyHeader, validateIdempotencyKeyHeader } from "../Hooks.ts"
import { getClient, renderOutput } from "../RootCommand.ts"
import { downloadTo, requireFullDownload } from "./Download.ts"

const USABLE_FILE_NAME = String.raw`one name of at most ${MAX_FILE_NAME_LENGTH} characters, without /, \ or control characters, not . or ..`

/** Every request of an upload in parts is safe to repeat. */
const SEND_AGAIN = {
	while: isTransientClientError,
	times: 3,
	schedule: Schedule.exponential("500 millis"),
}

const uploadCommand = Command.make(
	"upload",
	{
		path: Argument.String("path").pipe(Argument.withDescription("The local file to upload")),
		filename: Flag.String("filename").pipe(
			Flag.withMetavar("NAME"),
			Flag.withDescription("Name to store the file under (default: the local file's name)"),
			Flag.optional,
		),
		contentType: Flag.String("content-type").pipe(
			Flag.withMetavar("TYPE"),
			Flag.withDescription("Media type of the file (default: taken from the name)"),
			Flag.optional,
		),
		expiresInSeconds: Flag.Int("expires-in-seconds").pipe(
			Flag.withMetavar("SECONDS"),
			Flag.withDescription(
				"Delete the file automatically after this many seconds (1 hour to 365 days)",
			),
			Flag.optional,
		),
		idempotencyKey: Flag.String("idempotency-key").pipe(
			Flag.withMetavar("KEY"),
			Flag.withDescription("Key that makes a retried upload answer with the same file"),
			Flag.optional,
		),
	},
	(input) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const path = yield* Path.Path
			const named = Option.getOrElse(input.filename, () => path.basename(input.path))
			const filename = yield* Schema.decodeEffect(FileName)(named).pipe(
				Effect.mapError(() =>
					usageError(
						Option.isSome(input.filename)
							? `--filename ${JSON.stringify(named)} is not a usable file name: ${USABLE_FILE_NAME}.`
							: `${named}: not a usable file name (${USABLE_FILE_NAME}); pass --filename.`,
					),
				),
			)
			const contentType = Option.isNone(input.contentType)
				? undefined
				: yield* Schema.decodeEffect(ArtifactContentType)(input.contentType.value).pipe(
						Effect.mapError(() =>
							usageError("--content-type must be a valid media type, such as text/plain."),
						),
					)
			const expiresInSeconds = Option.getOrUndefined(input.expiresInSeconds)
			if (
				expiresInSeconds !== undefined &&
				(expiresInSeconds < MIN_FILE_LIFETIME_SECONDS ||
					expiresInSeconds > MAX_FILE_LIFETIME_SECONDS)
			) {
				return yield* usageError(
					`--expires-in-seconds must be between ${MIN_FILE_LIFETIME_SECONDS} and ${MAX_FILE_LIFETIME_SECONDS}.`,
				)
			}
			const idempotencyKey = Option.isNone(input.idempotencyKey)
				? undefined
				: yield* validateIdempotencyKeyHeader(input.idempotencyKey.value)
			const stat = yield* fs
				.stat(input.path)
				.pipe(Effect.mapError(() => usageError(`${input.path}: no such file.`)))
			if (stat.type !== "File") {
				return yield* usageError(`${input.path}: expected a file.`)
			}
			const size = Number(stat.size)
			if (size > MAX_PART_UPLOAD_FILE_BYTES) {
				return yield* usageError(
					`${input.path}: a file may be at most ${MAX_PART_UPLOAD_FILE_BYTES} bytes.`,
				)
			}
			const unreadable = (error: PlatformError.PlatformError) =>
				usageError(`${input.path}: ${error.message}`)
			const changed = (how: "grew" | "shrank" | "changed") =>
				usageError(`${input.path}: the file ${how} while it was being read. Try again.`)
			const client = yield* getClient
			if (size > MAX_MULTIPART_FILE_BYTES) {
				if (idempotencyKey !== undefined) {
					return yield* usageError(
						`--idempotency-key applies to files of up to ${MAX_MULTIPART_FILE_BYTES} bytes; a larger file is sent in parts, each retried on its own.`,
					)
				}
				const source = yield* fs.open(input.path).pipe(Effect.mapError(unreadable))
				const opened = yield* source.stat.pipe(Effect.mapError(unreadable))
				if (opened.type !== "File" || opened.size !== stat.size) {
					return yield* changed("changed")
				}
				const upload = yield* client.api.files
					.createUpload({
						payload: {
							filename,
							size,
							...(contentType === undefined ? {} : { content_type: contentType }),
							...(expiresInSeconds === undefined ? {} : { expires_in_seconds: expiresInSeconds }),
						},
					})
					.pipe(Effect.retry(SEND_AGAIN), Effect.mapError(formatClientError))
				const hash = createHash("sha256")
				for (let part = 1; part <= upload.parts; part++) {
					const start = (part - 1) * upload.part_size
					const bytes = new Uint8Array(Math.min(upload.part_size, size - start))
					let offset = 0
					while (offset < bytes.length) {
						const read = yield* source
							.read(bytes.subarray(offset))
							.pipe(Effect.mapError(unreadable))
						if (read === 0) {
							return yield* changed("shrank")
						}
						offset += read
					}
					const current = yield* source.stat.pipe(Effect.mapError(unreadable))
					if (current.size !== opened.size) {
						return yield* changed(current.size > opened.size ? "grew" : "shrank")
					}
					if (
						Option.getOrUndefined(current.mtime)?.getTime() !==
						Option.getOrUndefined(opened.mtime)?.getTime()
					) {
						return yield* changed("changed")
					}
					hash.update(bytes)
					yield* client.api.files
						.uploadPart({ params: { file_id: upload.id, part_number: part }, payload: bytes })
						.pipe(Effect.retry(SEND_AGAIN), Effect.mapError(formatClientError))
				}
				const file = yield* client.api.files
					.completeUpload({
						params: { file_id: upload.id },
						payload: { sha256: hash.digest("hex") },
					})
					.pipe(Effect.retry(SEND_AGAIN), Effect.mapError(formatClientError))
				return yield* renderOutput(file)
			}
			const bytes = new Uint8Array(size)
			let offset = 0
			yield* fs.stream(input.path, { bytesToRead: size + 1 }).pipe(
				Stream.mapError(unreadable),
				Stream.runForEach((chunk) => {
					if (chunk.byteLength > size - offset) {
						return changed("grew")
					}
					bytes.set(chunk, offset)
					offset += chunk.byteLength
					return Effect.void
				}),
			)
			if (offset !== size) {
				return yield* changed("shrank")
			}
			const headers = yield* ensureIdempotencyKeyHeader(
				client,
				idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey },
			)
			const file = yield* client.api.files
				.upload({
					query: {
						filename,
						...(contentType === undefined ? {} : { content_type: contentType }),
						...(expiresInSeconds === undefined ? {} : { expires_in_seconds: expiresInSeconds }),
					},
					headers,
					payload: bytes,
				})
				.pipe(Effect.mapError(formatClientError))
			yield* renderOutput(file)
		}).pipe(Effect.scoped),
).pipe(Command.withDescription("Upload a local file"))

const downloadCommand = Command.make(
	"download",
	{
		fileId: Flag.String("file-id").pipe(
			Flag.withMetavar("ID"),
			Flag.withDescription("The file to download"),
		),
		output: Flag.String("output").pipe(
			Flag.withAlias("o"),
			Flag.withMetavar("PATH"),
			Flag.withDescription(
				"The file or folder to write it to (default: the file's name, in this directory)",
			),
			Flag.optional,
		),
	},
	(input) =>
		Effect.gen(function* () {
			const client = yield* getClient
			const file_id = yield* Schema.decodeEffect(FileId)(input.fileId).pipe(
				Effect.mapError(() => usageError("--file-id must not be empty.")),
			)
			const file = yield* client.api.files
				.get({ params: { file_id } })
				.pipe(Effect.mapError(formatClientError))
			const written = yield* downloadTo(
				input.output,
				file.filename,
				Effect.gen(function* () {
					const response = yield* client.api.files.content({
						params: { file_id },
						responseMode: "response-only",
					})
					yield* requireFullDownload(response, "file", decodeFileContentResponse)
					return { body: streamResponseBody(response), file }
				}),
			)
			yield* renderOutput({ id: file.id, ...written })
		}).pipe(Effect.scoped),
).pipe(Command.withDescription("Download a file's bytes to a local path"))

export const filesCommands = [uploadCommand, downloadCommand] as const
