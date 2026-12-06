import type { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import type { TurnFailed } from "@checkfu/domain/Session/Harness.external"
import { MessageImage } from "@checkfu/domain/Session/SendUserMessage.command"
import { MAX_IMAGE_INPUT_BYTES } from "@checkfu/harnesses/session-protocol"
import type { HarnessImage } from "@checkfu/harnesses/session-protocol"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type { FileStoreService } from "../Files/FileStore.ts"
import { imageInputBytes, tooLargeMessage } from "../Http/MessageImages.ts"

const readStoredImages = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(MessageImage)),
)

export const storedImages = (json: string | undefined): ReadonlyArray<MessageImage> => {
	if (json === undefined || json === "") {
		return []
	}
	const read = readStoredImages(json)
	return read._tag === "Some" ? read.value : []
}

const unavailable = (file_id: string): TurnFailed => ({
	_tag: "TurnFailed",
	error_type: "image_unavailable",
	message: `Image file ${file_id} is no longer available. Send the image again.`,
	terminal: false,
})

const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
	const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}

/** Reads the stored images of one input for the harness, refusing what it would refuse for size. */
export const readTurnImages = (
	store: FileStoreService,
	files: Context.Service.Shape<typeof File>,
	images: ReadonlyArray<MessageImage>,
	text: string,
	where: string,
): Effect.Effect<ReadonlyArray<HarnessImage>, TurnFailed> =>
	Effect.gen(function* () {
		const read = yield* Effect.forEach(
			images,
			({ file_id, media_type }) =>
				Effect.gen(function* () {
					const state = yield* files.get(FileId.make(file_id))
					const body = state.status === "ready" ? yield* store.content(file_id) : null
					if (body === null) {
						return yield* Effect.fail(unavailable(file_id))
					}
					const bytes = concat(yield* Stream.runCollect(body))
					return { media_type, data: Base64.encode(bytes), size: bytes.byteLength }
				}).pipe(
					Effect.catchTag("FileStoreError", () => Effect.fail(unavailable(file_id))),
					Effect.catchDefect(() => Effect.fail(unavailable(file_id))),
				),
			{ concurrency: 4 },
		)
		const bytes = imageInputBytes(
			text,
			read.map(({ size }) => size),
		)
		if (bytes > MAX_IMAGE_INPUT_BYTES) {
			return yield* Effect.fail<TurnFailed>({
				_tag: "TurnFailed",
				error_type: "images_too_large",
				message: tooLargeMessage(where, bytes),
				terminal: false,
			})
		}
		return read.map(({ media_type, data }): HarnessImage => ({ media_type, data }))
	})
