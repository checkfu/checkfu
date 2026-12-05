export const readOAuthForm = async (request: Request): Promise<URLSearchParams | undefined> => {
	if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
		return undefined
	}
	if (request.body === null) {
		return new URLSearchParams()
	}
	const reader = request.body.getReader()
	const decoder = new TextDecoder("utf-8", { fatal: true })
	let size = 0
	let text = ""
	try {
		for (;;) {
			const part = await reader.read()
			if (part.done) {
				return new URLSearchParams(text + decoder.decode())
			}
			size += part.value.byteLength
			if (size > 196_608) {
				return undefined
			}
			text += decoder.decode(part.value, { stream: true })
		}
	} catch {
		return undefined
	} finally {
		void reader.cancel().catch(() => undefined)
		reader.releaseLock()
	}
}
