import type * as Cloudflare from "@alchemy.run/cloudflare"
import { FILE_UPLOAD_WINDOW_SECONDS } from "@checkfu/sdk/Limits"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type { BytesPurged, ReservationStale } from "./ByteOwner.ts"

export class FileStoreError extends Schema.TaggedError<
	FileStoreError,
	{ readonly brand: unique symbol }
>()("FileStoreError", { cause: Schema.Unknown }) {}

export class FileSizeMismatch extends Schema.TaggedError<
	FileSizeMismatch,
	{ readonly brand: unique symbol }
>()("FileSizeMismatch", { declared: Schema.Int, received: Schema.Int }) {}

export interface StoredBytes {
	readonly sha256: string
	readonly size: number
}

/** What an upload in parts was started with; the file record is written only on completion. */
export interface PartUploadPlan {
	readonly workspace_id: string
	readonly filename: string
	readonly content_type: string
	readonly size: number
	readonly part_size: number
	readonly expires_in_seconds: number
	readonly started_at: number
}

export interface PartUpload extends PartUploadPlan {
	readonly reservation: number
	readonly uploaded: ReadonlyArray<number>
	/** The file's content, once its parts were joined; its record may not be written yet. */
	readonly joined?: StoredBytes
}

export const uploadLapsed = (upload: Pick<PartUploadPlan, "started_at">, nowMs: number) =>
	nowMs >= upload.started_at + FILE_UPLOAD_WINDOW_SECONDS * 1000

export const partCount = (upload: Pick<PartUploadPlan, "size" | "part_size">) =>
	Math.ceil(upload.size / upload.part_size)

/** Bytes in part `part` (from 1): `part_size`, or the rest of the file for the last part. */
export const partBytes = (upload: Pick<PartUploadPlan, "size" | "part_size">, part: number) =>
	part < partCount(upload)
		? upload.part_size
		: upload.size - (partCount(upload) - 1) * upload.part_size

export type PartsJoined =
	| { readonly _tag: "Joined"; readonly bytes: StoredBytes; readonly upload: PartUpload }
	| { readonly _tag: "Missing"; readonly parts: ReadonlyArray<number> }
	| { readonly _tag: "Gone" }

export interface FileStoreService {
	/** Starts an upload in parts under the file's reservation. */
	readonly beginParts: (
		fileId: string,
		reservation: number,
		plan: PartUploadPlan,
	) => Effect.Effect<void, FileStoreError | BytesPurged | ReservationStale>
	readonly partUpload: (fileId: string) => Effect.Effect<PartUpload | null, FileStoreError>
	/** Stores one part, replacing an earlier copy; null when the upload is gone. */
	readonly putPart: (
		fileId: string,
		part: number,
		body: Stream.Stream<Uint8Array, FileStoreError>,
	) => Effect.Effect<PartUpload | null, FileStoreError | FileSizeMismatch>
	/**
	 * Joins every part into the file's content. Repeated, it answers the same until the reservation
	 * is released, the file is deleted or the upload lapses.
	 */
	readonly joinParts: (fileId: string) => Effect.Effect<PartsJoined, FileStoreError>
	readonly put: (
		fileId: string,
		reservation: number,
		body: Stream.Stream<Uint8Array, FileStoreError>,
		size: number,
	) => Effect.Effect<
		StoredBytes,
		FileStoreError | FileSizeMismatch | BytesPurged | ReservationStale
	>
	readonly measure: (
		body: Stream.Stream<Uint8Array, FileStoreError>,
	) => Effect.Effect<StoredBytes, FileStoreError>
	readonly content: (
		fileId: string,
		range?: ByteRange,
	) => Effect.Effect<Stream.Stream<Uint8Array, FileStoreError> | null, FileStoreError>
	readonly read: (
		fileId: string,
		range: ByteRange,
	) => Effect.Effect<Uint8Array | null, FileStoreError>
	readonly purge: (fileId: string) => Effect.Effect<void, FileStoreError>
	readonly release: (fileId: string, reservation: number) => Effect.Effect<void, FileStoreError>
}

export class FileStore extends Context.Service<FileStore, FileStoreService>()(
	"@checkfu/api/FileStore",
) {}

export const filePrefix = (scope: string, fileId: string) => `files/${scope}/${fileId}/`
export const fileContentKey = (scope: string, fileId: string) =>
	`${filePrefix(scope, fileId)}content`

export const fileContent =
	(
		scope: string,
		bucket: Pick<Cloudflare.R2.ReadBucketClient, "get">,
		runtime: RuntimeContext["Service"],
	): FileStoreService["content"] =>
	(fileId, range) =>
		bucket.get(fileContentKey(scope, fileId), range === undefined ? undefined : { range }).pipe(
			Effect.mapBoth({
				onSuccess: (object) =>
					object === null
						? null
						: object.body.pipe(Stream.mapError((cause) => new FileStoreError({ cause }))),
				onFailure: (cause) => new FileStoreError({ cause }),
			}),
			Effect.provideService(RuntimeContext, runtime),
		)

export const fileRange =
	(
		scope: string,
		bucket: Pick<Cloudflare.R2.ReadBucketClient, "get">,
		runtime: RuntimeContext["Service"],
	): FileStoreService["read"] =>
	(fileId, range) =>
		Effect.gen(function* () {
			const object = yield* bucket.get(fileContentKey(scope, fileId), { range })
			return object === null ? null : yield* object.bytes()
		}).pipe(
			Effect.mapError((cause) => new FileStoreError({ cause })),
			Effect.provideService(RuntimeContext, runtime),
		)
import type { ByteRange } from "./ByteRange.ts"
