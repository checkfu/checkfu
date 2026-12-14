/** The length a request declares for its body, or null when it declares none it can be held to. */
export const parseContentLength = (headers: Headers): number | null => {
	const raw = headers.get("content-length")
	if (raw === null) {
		return null
	}
	let max: number | null = null
	for (const part of raw.split(",")) {
		const trimmed = part.trim()
		if (!/^\d+$/u.test(trimmed)) {
			return null
		}
		const parsed = Number(trimmed)
		const value = Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY
		max = max === null ? value : Math.max(max, value)
	}
	return max
}

type BoundedBodyReadResult =
	| { readonly ok: true; readonly bytes: Uint8Array<ArrayBuffer> }
	| { readonly ok: false; readonly limitBytes: number }

/**
 * Reads an HTTP request body up to `maxBytes` without buffering past the limit.
 * Checks `Content-Length` up front and cancels the underlying stream immediately
 * if the cumulative received bytes exceed `maxBytes`.
 */
export const readRequestBodyBounded = async (
	request: Request,
	maxBytes: number,
): Promise<BoundedBodyReadResult> => {
	const declared = parseContentLength(request.headers)
	if (declared !== null && declared > maxBytes) {
		await request.body?.cancel().catch(() => undefined)
		return { ok: false, limitBytes: maxBytes }
	}
	if (request.body === null) {
		return { ok: true, bytes: new Uint8Array(new ArrayBuffer(0)) }
	}
	const reader = request.body.getReader()
	const chunks: Array<Uint8Array> = []
	let total = 0
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			if (value.byteLength === 0) {
				continue
			}
			total += value.byteLength
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined)
				return { ok: false, limitBytes: maxBytes }
			}
			chunks.push(value)
		}
	} finally {
		reader.releaseLock()
	}
	const merged = new Uint8Array(new ArrayBuffer(total))
	let offset = 0
	for (const chunk of chunks) {
		merged.set(chunk, offset)
		offset += chunk.byteLength
	}
	return { ok: true, bytes: merged }
}
