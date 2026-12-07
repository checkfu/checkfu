import { MAX_MESSAGE_IMAGES } from "@checkfu/sdk/Limits"
import * as Base64 from "effect/encoding/Base64"
import {
	encodedImages,
	imageDraftSizeError,
	inlineTooLarge,
	isImageMediaType,
} from "./SessionImages.ts"
import type { SessionImageDraft, SessionImageRead } from "./SessionImages.ts"

export const readSessionImages = async (
	files: ReadonlyArray<File>,
	text: string,
	retained: ReadonlyArray<SessionImageDraft>,
	signal: AbortSignal,
): Promise<typeof SessionImageRead.Type> => {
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
		signal.throwIfAborted()
		const buffer = await file.arrayBuffer()
		signal.throwIfAborted()
		images.push({ name: file.name, mediaType, data: Base64.encode(new Uint8Array(buffer)) })
	}
	return { images, error: null }
}
