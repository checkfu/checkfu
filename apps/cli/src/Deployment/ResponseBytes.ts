import { joinBytes } from "@checkfu/sdk/JoinBytes"
export const readResponseBytes = async (
	body: ReadableStream<Uint8Array>,
	limit: number,
	tooLarge = "Download exceeds the supported size.",
	onReadError?: () => Error,
): Promise<Uint8Array<ArrayBuffer>> => {
	const chunks: Array<Uint8Array> = []
	const reader = body.getReader()
	let size = 0
	try {
		for (;;) {
			const read = reader.read()
			const next = await (onReadError === undefined
				? read
				: read.catch(() => {
						throw onReadError()
					}))
			if (next.done) {
				break
			}
			const length = next.value.byteLength
			size += length
			if (size > limit) {
				void reader.cancel().catch(() => undefined)
				throw new Error(tooLarge)
			}
			if (length > 0) {
				chunks.push(next.value)
			}
		}
	} finally {
		reader.releaseLock()
	}
	return joinBytes(chunks)
}
