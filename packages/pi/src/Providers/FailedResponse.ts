import { redactProviderErrorText } from "./ProviderFailures.ts"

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

const bodyErrorType = (body: string): string | undefined => {
	try {
		const parsed: unknown = JSON.parse(body)
		const error =
			typeof parsed === "object" && parsed !== null ? (parsed as { error?: unknown }).error : null
		if (typeof error !== "object" || error === null) {
			return undefined
		}
		const record = error as { type?: unknown; code?: unknown }
		return token(record.type) ?? token(record.code)
	} catch {
		return undefined
	}
}

/**
 * Reads a failed response from a clone of it, so the caller's own copy stays unread. Never throws:
 * a body that cannot be read leaves the status and the request id.
 */
export const readFailedResponse = async (clone: Response): Promise<FailedResponse> => {
	const requestId =
		token(clone.headers.get("request-id")) ?? token(clone.headers.get("x-request-id"))
	let body = ""
	try {
		body = await clone.text()
	} catch {
		/* The status and the request id are still known. */
	}
	const errorType = bodyErrorType(body)
	return {
		status: clone.status,
		...(errorType === undefined ? {} : { errorType }),
		message: redactProviderErrorText(body),
		...(requestId === undefined ? {} : { requestId }),
	}
}
