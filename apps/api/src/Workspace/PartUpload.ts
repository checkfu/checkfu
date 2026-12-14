/** An object being stored in parts: every part but the last is the same size. */
export interface PartUpload<Part> {
	readonly uploadPart: (partNumber: number, bytes: Uint8Array) => Promise<Part>
	readonly complete: (parts: ReadonlyArray<Part>) => Promise<void>
	readonly abort: () => Promise<void>
}

/**
 * Stores a body of unknown length, holding one part of it in memory at a time. A body that fits in
 * one part is put whole. The object appears only once the whole body is stored: a body that fails,
 * or that is over `maxBytes`, leaves the object as it was. Returns the bytes stored, or null for a
 * body over `maxBytes`.
 */
export const storeInParts = async <Part>(input: {
	readonly body: ReadableStream<Uint8Array>
	readonly partBytes: number
	readonly maxBytes: number
	readonly put: (bytes: Uint8Array) => Promise<void>
	readonly begin: () => Promise<PartUpload<Part>>
}): Promise<number | null> => {
	const reader = input.body.getReader()
	let buffer = new Uint8Array(input.partBytes)
	let filled = 0
	let total = 0
	let upload: PartUpload<Part> | undefined
	const parts: Array<Part> = []
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			total += value.byteLength
			if (total > input.maxBytes) {
				await reader.cancel().catch(() => undefined)
				await upload?.abort().catch(() => undefined)
				return null
			}
			let offset = 0
			while (offset < value.byteLength) {
				if (filled === input.partBytes) {
					upload ??= await input.begin()
					parts.push(await upload.uploadPart(parts.length + 1, buffer))
					buffer = new Uint8Array(input.partBytes)
					filled = 0
				}
				const taken = Math.min(input.partBytes - filled, value.byteLength - offset)
				buffer.set(value.subarray(offset, offset + taken), filled)
				filled += taken
				offset += taken
			}
		}
		if (upload === undefined) {
			await input.put(buffer.subarray(0, filled))
			return total
		}
		parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, filled)))
		await upload.complete(parts)
		return total
	} catch (error) {
		await reader.cancel().catch(() => undefined)
		await upload?.abort().catch(() => undefined)
		throw error
	} finally {
		reader.releaseLock()
	}
}
