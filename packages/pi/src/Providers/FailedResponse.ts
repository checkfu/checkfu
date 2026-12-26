import { providerErrorType, redactProviderErrorText } from "./ProviderFailures.ts"

/** What a provider said when it answered a model request with an error status, safe to log. */
export interface FailedResponse {
	readonly status: number
	/** The provider's own error type (`not_found_error`), when its JSON body has one. */
	readonly errorType?: string
	/** The provider's message, redacted and bounded; empty when the body held none. */
	readonly message: string
	/** The provider's request id header, which its support asks for. */
	readonly requestId?: string
}

const TOKEN = /^[\w.-]{1,100}$/

const token = (value: unknown): string | undefined =>
	typeof value === "string" && TOKEN.test(value) ? value : undefined

const MAX_DIAGNOSTIC_BYTES = 16 * 1024
const DIAGNOSTIC_TIMEOUT_MS = 500

export const readProviderBody = async (body: ReadableStream<Uint8Array> | null) => {
	if (body === null) {
		return ""
	}
	const reader = body.getReader()
	const bytes = new Uint8Array(MAX_DIAGNOSTIC_BYTES)
	let length = 0
	let expired = false
	// Cancellation of one branch may wait for the provider SDK to finish its own copy.
	const cancel = () => {
		void reader.cancel().catch(() => undefined)
	}
	const timer = setTimeout(() => {
		expired = true
		cancel()
	}, DIAGNOSTIC_TIMEOUT_MS)
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (expired) {
				return undefined
			}
			if (done) {
				return new TextDecoder().decode(bytes.subarray(0, length))
			}
			if (value.byteLength > bytes.length - length) {
				cancel()
				return undefined
			}
			bytes.set(value, length)
			length += value.byteLength
		}
	} finally {
		clearTimeout(timer)
		reader.releaseLock()
	}
}

/** Read only the diagnostic clone. Partial bodies cannot be safely redacted. */
export const readFailedResponse = async (clone: Response): Promise<FailedResponse> => {
	const requestId =
		token(clone.headers.get("request-id")) ?? token(clone.headers.get("x-request-id"))
	const body = await readProviderBody(clone.body).catch(() => undefined)
	const details = { status: clone.status, ...(requestId === undefined ? {} : { requestId }) }
	if (body === undefined) {
		return { ...details, message: "Provider error body unavailable." }
	}
	const errorType = providerErrorType(body)
	return {
		...details,
		...(errorType === undefined ? {} : { errorType }),
		message: redactProviderErrorText(body),
	}
}
