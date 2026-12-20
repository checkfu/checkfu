import { IMAGE_MEDIA_TYPES } from "@checkfu/sdk/Schemas"
import type { ImageMediaType } from "@checkfu/sdk/Schemas"

const matches = (bytes: Uint8Array, expected: ReadonlyArray<number>, offset = 0) =>
	expected.every((byte, index) => bytes[offset + index] === byte)

const signatures: Readonly<Record<ImageMediaType, (bytes: Uint8Array) => boolean>> = {
	"image/png": (bytes) => matches(bytes, [137, 80, 78, 71, 13, 10, 26, 10]),
	"image/jpeg": (bytes) => matches(bytes, [255, 216, 255]),
	"image/gif": (bytes) =>
		matches(bytes, [71, 73, 70, 56, 55, 97]) || matches(bytes, [71, 73, 70, 56, 57, 97]),
	"image/webp": (bytes) => matches(bytes, [82, 73, 70, 70]) && matches(bytes, [87, 69, 66, 80], 8),
}

/** The image type its first bytes say, or undefined when they are no PNG, JPEG, GIF or WebP. */
export const imageMediaTypeOf = (bytes: Uint8Array): ImageMediaType | undefined =>
	IMAGE_MEDIA_TYPES.find((mediaType) => signatures[mediaType](bytes))

export const IMAGE_FORMAT_NAMES: Readonly<Record<ImageMediaType, string>> = {
	"image/png": "PNG",
	"image/jpeg": "JPEG",
	"image/gif": "GIF",
	"image/webp": "WebP",
}
