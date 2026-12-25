import { decodeFileContentResponse } from "@checkfu/sdk/FileTransfer"
import {
	MAX_FILE_LIFETIME_SECONDS,
	MAX_MULTIPART_FILE_BYTES,
	MAX_PART_UPLOAD_FILE_BYTES,
	MIN_FILE_LIFETIME_SECONDS,
} from "@checkfu/sdk/Limits"
import { ArtifactContentType, FileId, FileName } from "@checkfu/sdk/Schemas"
import { cancelResponseBody, streamResponseBody } from "@checkfu/sdk/Transport"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { createHash } from "node:crypto"
import { formatClientError, isTransientClientError, usageError } from "../Errors.ts"
import { ensureIdempotencyKeyHeader, validateIdempotencyKeyHeader } from "../Hooks.ts"
import { getClient, renderOutput } from "../RootCommand.ts"
import { downloadTarget, downloadTo } from "./Download.ts"

const USABLE_FILE_NAME = String.raw`one name, without / or \, not . or ..`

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
			const readRange = (start: number, length: number) =>
				Effect.gen(function* () {
					const bytes = new Uint8Array(length)
					const last = start + length === size
					let offset = 0
					yield* fs
						.stream(input.path, { offset: start, bytesToRead: last ? length + 1 : length })
						.pipe(
							Stream.mapError((error) => usageError(`${input.path}: ${error.message}`)),
							Stream.runForEach((chunk) => {
								if (chunk.byteLength > length - offset) {
									return usageError(
										`${input.path}: the file grew while it was being read. Try again.`,
									)
								}
								bytes.set(chunk, offset)
								offset += chunk.byteLength
								return Effect.void
							}),
						)
					if (offset !== length) {
						return yield* usageError(
							`${input.path}: the file shrank while it was being read. Try again.`,
						)
					}
					return bytes
				})
			const client = yield* getClient
			if (size > MAX_MULTIPART_FILE_BYTES) {
				if (idempotencyKey !== undefined) {
					return yield* usageError(
						`--idempotency-key applies to files of up to ${MAX_MULTIPART_FILE_BYTES} bytes; a larger file is sent in parts, each retried on its own.`,
					)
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
					.pipe(Effect.mapError(formatClientError))
				const hash = createHash("sha256")
				for (let part = 1; part <= upload.parts; part++) {
					const start = (part - 1) * upload.part_size
					const bytes = yield* readRange(start, Math.min(upload.part_size, size - start))
					hash.update(bytes)
					yield* client.api.files
						.uploadPart({ params: { file_id: upload.id, part_number: part }, payload: bytes })
						.pipe(
							Effect.retry({
								while: isTransientClientError,
								times: 3,
								schedule: Schedule.exponential("500 millis"),
							}),
							Effect.mapError(formatClientError),
						)
				}
				const file = yield* client.api.files
					.completeUpload({
						params: { file_id: upload.id },
						payload: { sha256: hash.digest("hex") },
					})
					.pipe(Effect.mapError(formatClientError))
				return yield* renderOutput(file)
			}
			const bytes = yield* readRange(0, size)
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
		}),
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
			Flag.withDescription("Where to write it (default: the file's name, in this directory)"),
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
			const target = downloadTarget(input.output, file.filename)
			const size = yield* downloadTo(
				target,
				Effect.gen(function* () {
					const response = yield* client.api.files.content({
						params: { file_id },
						responseMode: "response-only",
					})
					if (response.status === 200) {
						return { body: streamResponseBody(response), file }
					}
					if (response.status === 206 || response.status === 304) {
						yield* cancelResponseBody(response)
						return yield* usageError(
							`The server returned HTTP ${response.status} for a full download.`,
						)
					}
					yield* decodeFileContentResponse(response)
					return yield* usageError("Unexpected file download response.")
				}),
			)
			yield* renderOutput({ id: file.id, path: target.path, size })
		}).pipe(Effect.scoped),
).pipe(Command.withDescription("Download a file's bytes to a local path"))

export const filesCommands = [uploadCommand, downloadCommand] as const
