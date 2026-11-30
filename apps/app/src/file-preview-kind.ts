export const IMAGE_BYTES = 2 * 1024 * 1024
const images = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"])

export interface PreviewFile {
	readonly id: string
	readonly content_type: string
	readonly size: number
}

export const previewKind = (file: PreviewFile): "text" | "image" | undefined => {
	const mime = file.content_type.split(";")[0]?.trim().toLowerCase() ?? ""
	if (images.has(mime) && file.size <= IMAGE_BYTES) {
		return "image"
	}
	return mime.startsWith("text/") ||
		["application/json", "application/xml", "application/javascript"].includes(mime) ||
		mime.endsWith("+json") ||
		mime.endsWith("+xml")
		? "text"
		: undefined
}
