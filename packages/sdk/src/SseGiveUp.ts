import {
	APIConnectionError,
	APIConnectionTimeoutError,
	isAPIStatusError,
	makeApiStatusError,
} from "./ErrorClasses.ts"
import type { CheckfuSdkError } from "./ErrorClasses.ts"

/** The error a stream ends with once its reconnects are used up, with how to go on in its message. */
export const gaveUp = (error: CheckfuSdkError, advice: string | undefined): CheckfuSdkError => {
	if (advice === undefined) {
		return error
	}
	const message = `${error.message} ${advice}`
	if (isAPIStatusError(error)) {
		return makeApiStatusError(error.status, message, {
			errorType: error.errorType,
			requestId: error.requestId,
			headers: error.headers === undefined ? undefined : Object.fromEntries(error.headers),
			body: error.body,
		})
	}
	if (error._tag === "APIConnectionTimeoutError") {
		return new APIConnectionTimeoutError({ message, cause: error.cause })
	}
	return error._tag === "APIConnectionError"
		? new APIConnectionError({ message, cause: error.cause, transient: error.transient })
		: error
}
