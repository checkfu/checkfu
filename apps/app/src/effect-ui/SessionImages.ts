import { IMAGE_MEDIA_TYPES, MAX_EVENTS_BODY_BYTES } from "@checkfu/sdk/Limits"
import type { ImageInputBlock } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"

const ImageMediaType = Schema.Literals(IMAGE_MEDIA_TYPES)
export const SessionImageDraft = Schema.Struct({
	name: Schema.String,
	mediaType: ImageMediaType,
	data: Schema.String,
})
export type SessionImageDraft = typeof SessionImageDraft.Type
export const SessionImageRead = Schema.Struct({
	images: Schema.Array(SessionImageDraft),
	error: Schema.NullOr(Schema.String),
})
export const isImageMediaType = Schema.is(ImageMediaType)
export const imageDraftSizeError = "The message is too large. Choose fewer or smaller images."
const utf8 = new TextEncoder()

const sessionImageContent = ({ mediaType, data }: SessionImageDraft): ImageInputBlock => ({
	type: "image",
	source: { type: "base64", media_type: mediaType, data },
})

export const sessionMessageBody = (text: string, draft: ReadonlyArray<SessionImageDraft>) => {
	const images = draft.map(sessionImageContent)
	return {
		events: [
			{
				type: "user.message" as const,
				content: text.trim() === "" ? images : [{ type: "text" as const, text }, ...images],
			},
		],
	}
}

export const inlineTooLarge = (
	text: string,
	images: ReadonlyArray<{
		readonly mediaType: typeof ImageMediaType.Type
		readonly encodedLength: number
	}>,
): boolean => {
	const shape = images.map(({ mediaType }) => ({ name: "", mediaType, data: "" }))
	const bytes = utf8.encode(JSON.stringify(sessionMessageBody(text, shape))).byteLength
	return (
		bytes + images.reduce((sum, { encodedLength }) => sum + encodedLength, 0) >
		MAX_EVENTS_BODY_BYTES
	)
}

export const encodedImages = (images: ReadonlyArray<SessionImageDraft>) =>
	images.map(({ mediaType, data }) => ({ mediaType, encodedLength: data.length }))

export const imageDraftTooLarge = (text: string, images: ReadonlyArray<SessionImageDraft>) =>
	images.length > 0 && inlineTooLarge(text, encodedImages(images))
