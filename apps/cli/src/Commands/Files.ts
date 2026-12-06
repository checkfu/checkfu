import { decodeFileContentResponse } from "@checkfu/sdk/FileTransfer"
import { MAX_FILE_LIFETIME_SECONDS, MIN_FILE_LIFETIME_SECONDS } from "@checkfu/sdk/Limits"
import { ArtifactContentType, FileId, FileName, MAX_FILE_BYTES } from "@checkfu/sdk/Schemas"
import { cancelResponseBody, streamResponseBody } from "@checkfu/sdk/Transport"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { formatClientError, usageError } from "../Errors.ts"
import { ensureIdempotencyKeyHeader, validateIdempotencyKeyHeader } from "../Hooks.ts"
import { getClient, renderOutput } from "../RootCommand.ts"
import { downloadTo } from "./Download.ts"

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
				Effect.mapError(() => usageError(`${named}: not a usable file name; pass --filename.`)),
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
			if (size > MAX_FILE_BYTES) {
				return yield* usageError(`${input.path}: a file may be at most ${MAX_FILE_BYTES} bytes.`)
			}
			const bytes = new Uint8Array(size)
			let offset = 0
			yield* fs.stream(input.path, { bytesToRead: size + 1 }).pipe(
				Stream.mapError((error) => usageError(`${input.path}: ${error.message}`)),
				Stream.runForEach((chunk) => {
					if (chunk.byteLength > size - offset) {
						return usageError(`${input.path}: the file grew while it was being read. Try again.`)
					}
					bytes.set(chunk, offset)
					offset += chunk.byteLength
					return Effect.void
				}),
			)
			if (offset !== size) {
				return yield* usageError(
					`${input.path}: the file shrank while it was being read. Try again.`,
				)
			}
			const client = yield* getClient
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
			const target = Option.getOrElse(input.output, () => file.filename)
			const size = yield* downloadTo(
				target,
				file,
				Effect.gen(function* () {
					const response = yield* client.api.files.content({
						params: { file_id },
						responseMode: "response-only",
					})
					if (response.status === 200) {
						return streamResponseBody(response)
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
			yield* renderOutput({ id: file.id, path: target, size })
		}).pipe(Effect.scoped),
).pipe(Command.withDescription("Download a file's bytes to a local path"))

export const filesCommands = [uploadCommand, downloadCommand] as const
