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

const previewFailure = () => new Error("Could not load the preview. Try again.")

const textDecoderFor = (contentType: string): TextDecoder => {
	const first = contentType.indexOf(";")
	if (first === -1) {
		return new TextDecoder()
	}
	const parameter =
		/;\s*(?:([!#$%&'*+\-.^_`|~0-9A-Za-z]+)\s*=\s*(?:"((?:[^"\\\r\n]|\\[^\r\n])*)"|([!#$%&'*+\-.^_`|~0-9A-Za-z]+))\s*)?(?=;|$)/uy
	parameter.lastIndex = first
	for (
		let match = parameter.exec(contentType);
		match !== null;
		match = parameter.exec(contentType)
	) {
		if (match[1]?.toLowerCase() !== "charset") {
			continue
		}
		const label = match[2]?.replaceAll(/\\([^\r\n])/gu, "$1") ?? match[3]
		try {
			return new TextDecoder(label)
		} catch {
			return new TextDecoder()
		}
	}
	return new TextDecoder()
}

const checkPreviewResponse = (response: Response, fileSize: number, prefixSize: number) => {
	const coding = response.headers.get("content-encoding")?.trim().toLowerCase()
	const identity = coding === undefined || coding === "identity"
	const rawLength = response.headers.get("content-length")
	const length =
		!identity || rawLength === null
			? undefined
			: /^\d+$/u.test(rawLength)
				? Number(rawLength)
				: Number.NaN
	if (response.status === 206) {
		const range = /^bytes 0-(\d+)\/(\d+)$/iu.exec(response.headers.get("content-range") ?? "")
		if (
			range === null ||
			prefixSize === 0 ||
			Number(range[1]) !== prefixSize - 1 ||
			Number(range[2]) !== fileSize ||
			(length !== undefined && length !== prefixSize)
		) {
			throw previewFailure()
		}
		return
	}
	if (
		response.status !== 200 ||
		response.headers.has("content-range") ||
		(length !== undefined && length !== fileSize)
	) {
		throw previewFailure()
	}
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
		void response.body?.cancel().catch(() => undefined)
		throw new Error(
			response.status === 401
				? "Sign in again to preview saved files."
				: response.status === 404
					? "This saved file is no longer available."
					: "Could not load the preview. Try again.",
		)
	}
	const expected = Math.min(file.size, limit + 1)
	try {
		checkPreviewResponse(response, file.size, expected)
	} catch (error) {
		void response.body?.cancel().catch(() => undefined)
		throw error
	}
	const bytes = new Uint8Array(expected)
	const exactBody = response.status === 206 || expected === file.size
	let size = 0
	let emptyReads = 0
	const reader = response.body?.getReader()
	try {
		while (reader !== undefined && (exactBody || size < expected)) {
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
			if (part.value.byteLength > (exactBody ? expected : file.size) - size) {
				throw previewFailure()
			}
			const chunk = part.value.subarray(0, expected - size)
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
	if (size !== expected) {
		throw previewFailure()
	}
	if (kind === "image") {
		return {
			kind,
			source: `data:${file.content_type.split(";")[0]};base64,${base64(bytes.subarray(0, size))}`,
		}
	}
	const truncated = file.size > limit
	return {
		kind,
		text: textDecoderFor(file.content_type).decode(bytes.subarray(0, Math.min(size, limit)), {
			stream: truncated,
		}),
		truncated,
	}
}
