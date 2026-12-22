import { MAX_MESSAGE_IMAGES } from "@checkfu/sdk/Limits"
import { Effect } from "effect"
import { HtmlFiles } from "effect/ui/html"
import * as Base64 from "effect/encoding/Base64"
import {
	encodedImages,
	imageDraftSizeError,
	inlineTooLarge,
	isImageMediaType,
} from "./SessionImages.ts"
import type { SessionImageDraft, SessionImageRead } from "./SessionImages.ts"

export const readSessionImages = (
	files: ReadonlyArray<File>,
	text: string,
	retained: ReadonlyArray<SessionImageDraft>,
): Effect.Effect<typeof SessionImageRead.Type, HtmlFiles.FileReadError> =>
	Effect.gen(function* () {
		if (files.length + retained.length > MAX_MESSAGE_IMAGES) {
			return { images: [], error: `A message can have up to ${MAX_MESSAGE_IMAGES} images.` }
		}
		const selected = []
		for (const file of files) {
			const mediaType = file.type
			if (!isImageMediaType(mediaType) || file.size === 0) {
				return { images: [], error: "Choose a PNG, JPEG, GIF or WebP image." }
			}
			selected.push({ file, mediaType, encodedLength: 4 * Math.ceil(file.size / 3) })
		}
		if (inlineTooLarge(text, [...encodedImages(retained), ...selected])) {
			return { images: [], error: imageDraftSizeError }
		}
		const images: Array<SessionImageDraft> = []
		for (const { file, mediaType } of selected) {
			const buffer = yield* Effect.tryPromise({
				try: (signal) =>
					new Response(file.stream().pipeThrough(new TransformStream(), { signal })).arrayBuffer(),
				catch: (cause) => new HtmlFiles.FileReadError({ cause }),
			})
			images.push({ name: file.name, mediaType, data: Base64.encode(new Uint8Array(buffer)) })
		}
		return { images, error: null }
	})
