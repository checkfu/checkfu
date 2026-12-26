import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { cancelResponseBody } from "@checkfu/sdk/Transport"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import type * as PlatformError from "effect/PlatformError"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import { formatClientError, usageError } from "../Errors.ts"

type DownloadError = Parameters<typeof formatClientError>[0]

/** A download's body, with the size and sha256 it must match. */
export interface DownloadBody {
	readonly body: Stream.Stream<Uint8Array, DownloadError>
	readonly file: { readonly size: number; readonly sha256: string }
}

/** Refuses a download that is partial or unchanged, and reads any other answer as the API's error. */
export const requireFullDownload = <E, R>(
	response: HttpClientResponse.HttpClientResponse,
	what: string,
	decode: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<unknown, E, R>,
) =>
	Effect.gen(function* () {
		if (response.status === 200) {
			return
		}
		if (response.status === 206 || response.status === 304) {
			yield* cancelResponseBody(response)
			return yield* usageError(`The server returned HTTP ${response.status} for a full download.`)
		}
		yield* decode(response)
		return yield* usageError(`Unexpected ${what} download response.`)
	})

/** Writes a download to the path or folder given with --output, or to the file's own name here. */
export const downloadTo = <R>(
	output: Option.Option<string>,
	ownName: string,
	read: Effect.Effect<DownloadBody, DownloadError, R>,
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const given = Option.getOrElse(output, () => ownName)
		if (given === "-") {
			return yield* usageError("--output takes a file or a folder, not - for standard output.")
		}
		const intoFolder = yield* fs.stat(given).pipe(
			Effect.map(({ type }) => type === "Directory"),
			Effect.orElseSucceed(() => false),
		)
		const target = intoFolder && Option.isSome(output) ? path.join(given, ownName) : given
		const unwritable = (error: PlatformError.PlatformError) =>
			usageError(`${target}: ${error.message}`)
		const targetExists = () =>
			usageError(
				Option.isSome(output)
					? `${target} already exists; choose another --output path or remove the file.`
					: `${target} already exists; pass --output to write somewhere else.`,
			)
		if (yield* Effect.mapError(fs.exists(target), unwritable)) {
			return yield* targetExists()
		}
		const random = yield* SecureRandom.SecureRandom
		const suffix = Hex.encode(yield* random.randomBytes(12))
		// Pin staging to the physical parent so cleanup survives changes to a symlink.
		const parent = yield* Effect.tryPromise({
			try: () => realpath(path.dirname(target)),
			catch: () =>
				usageError(
					`${target}: the folder ${path.dirname(target)} does not exist or cannot be opened.`,
				),
		})
		const temporary = path.join(parent, `checkfu-download-${suffix}`)
		yield* Effect.acquireRelease(fs.makeDirectory(temporary, { mode: 0o700 }), () =>
			Effect.orDie(fs.remove(temporary, { recursive: true, force: true })),
		).pipe(Effect.mapError(unwritable))
		const { body, file } = yield* read.pipe(Effect.mapError(formatClientError))
		const partial = `${temporary}${path.sep}content`
		const mismatch = (reason: string) =>
			usageError(`${target}: downloaded file failed integrity verification. ${reason}`)
		const hash = createHash("sha256")
		let received = 0
		const verified = body.pipe(
			Stream.mapError(formatClientError),
			Stream.tap((chunk) =>
				Effect.suspend(() => {
					received += chunk.byteLength
					if (received > file.size) {
						return mismatch(`The response exceeds the expected ${file.size} bytes.`)
					}
					hash.update(chunk)
					return Effect.void
				}),
			),
		)
		yield* Stream.run(verified, Sink.mapError(fs.sink(partial, { flag: "wx" }), unwritable))
		if (received !== file.size) {
			return yield* mismatch(`Expected ${file.size} bytes and received ${received}.`)
		}
		if (hash.digest("hex") !== file.sha256) {
			return yield* mismatch("The SHA-256 digest differs from the file metadata.")
		}
		yield* fs
			.link(partial, target)
			.pipe(
				Effect.mapError((error) =>
					error.reason._tag === "AlreadyExists" ? targetExists() : unwritable(error),
				),
			)
		return { path: target, size: received }
	}).pipe(Effect.scoped)
