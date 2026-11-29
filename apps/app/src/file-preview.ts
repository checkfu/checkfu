const TEXT_BYTES = 64 * 1024
const IMAGE_BYTES = 2 * 1024 * 1024
const images = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"])

export interface PreviewFile {
	readonly id: string
	readonly content_type: string
	readonly size: number
}

export type FilePreviewResult =
	| { readonly kind: "text"; readonly text: string; readonly truncated: boolean }
	| { readonly kind: "image"; readonly source: string }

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

const base64 = (bytes: Uint8Array): string => {
	const parts: Array<string> = []
	for (let offset = 0; offset < bytes.length; offset += 32_768) {
		parts.push(String.fromCharCode(...bytes.subarray(offset, offset + 32_768)))
	}
	return btoa(parts.join(""))
}

export async function loadFilePreview(
	file: PreviewFile,
	signal: AbortSignal,
): Promise<FilePreviewResult> {
	const kind = previewKind(file)
	if (kind === undefined) {
		throw new Error("Download this file to open it.")
	}
	const limit = kind === "image" ? IMAGE_BYTES : TEXT_BYTES
	const response = await fetch(`/v1/files/${encodeURIComponent(file.id)}/content`, {
		signal,
		headers: file.size === 0 ? {} : { range: `bytes=0-${limit}` },
	})
	if (!response.ok) {
		throw new Error(
			response.status === 401
				? "Sign in again to preview saved files."
				: response.status === 404
					? "This saved file is no longer available."
					: "Could not load the preview. Try again.",
		)
	}
	const bytes = new Uint8Array(limit + 1)
	let size = 0
	let emptyReads = 0
	const reader = response.body?.getReader()
	try {
		while (reader !== undefined && size <= limit) {
			signal.throwIfAborted()
			const part = await reader.read()
			if (part.done) {
				break
			}
			if (part.value.length === 0) {
				emptyReads += 1
				if (emptyReads === 32) {
					throw new Error("The preview response stopped sending data. Try again.")
				}
				continue
			}
			emptyReads = 0
			const chunk = part.value.subarray(0, limit + 1 - size)
			bytes.set(chunk, size)
			size += chunk.length
		}
	} finally {
		if (reader !== undefined) {
			void reader.cancel().catch(() => undefined)
			reader.releaseLock()
		}
	}
	signal.throwIfAborted()
	if (kind === "image") {
		if (size > limit) {
			throw new Error("This image exceeds the 2 MiB preview limit. Download it to open it.")
		}
		return {
			kind,
			source: `data:${file.content_type.split(";")[0]};base64,${base64(bytes.subarray(0, size))}`,
		}
	}
	const truncated = size > limit || file.size > limit
	return {
		kind,
		text: new TextDecoder().decode(bytes.subarray(0, Math.min(size, limit)), { stream: truncated }),
		truncated,
	}
}
