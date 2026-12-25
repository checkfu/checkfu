import type { ApiError } from "@checkfu/sdk/Api"
import {
	apiErrorStatus,
	isApiErrorEnvelope,
	isTransientHttpError,
	isTransientHttpStatus,
} from "@checkfu/sdk/Errors"
import type { ApiErrorEnvelope } from "@checkfu/sdk/Errors"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import { connectionFailureMessage, MAY_BE_DONE } from "@checkfu/sdk/Transport"
import * as Data from "effect/Data"
import * as Sse from "effect/encoding/Sse"
import * as HttpClientError from "effect/http/HttpClientError"
import * as Predicate from "effect/Predicate"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"

export { apiErrorStatus, isApiErrorEnvelope, isTransientHttpError, isTransientHttpStatus }
export type { ApiErrorEnvelope }

export const SUCCESS_EXIT_CODE = 0
export const FAILURE_EXIT_CODE = 1
export const USAGE_EXIT_CODE = 2
export const ACTION_REQUIRED_EXIT_CODE = 3
export const NOT_FOUND_EXIT_CODE = 4
export const CONFLICT_EXIT_CODE = 5
export const AUTH_EXIT_CODE = 6
export const RETRY_EXIT_CODE = 7
export const INTERRUPTED_EXIT_CODE = 130

export class CliFailure extends Data.TaggedError("CliFailure")<{
	readonly message: string
	readonly exitCode: number
	/** Set when the server the command used is the likely cause, so its address and key are worth naming. */
	readonly server?: "address" | "refused_key"
}> {
	override readonly [Runtime.errorReported] = false
	override get [Runtime.errorExitCode](): number {
		return this.exitCode
	}
}

export const isCliFailure = (value: unknown): value is CliFailure =>
	Predicate.isTagged(value, "CliFailure") &&
	"message" in value &&
	typeof value.message === "string" &&
	"exitCode" in value &&
	typeof value.exitCode === "number"

/** The same failure, with the reason to name the server under it. */
export const aboutServer = (
	{ message, exitCode }: CliFailure,
	server: NonNullable<CliFailure["server"]>,
): CliFailure => new CliFailure({ message, exitCode, server })

export const failure = (message: string): CliFailure =>
	new CliFailure({ message, exitCode: FAILURE_EXIT_CODE })

export const usageError = (message: string): CliFailure =>
	new CliFailure({ message, exitCode: USAGE_EXIT_CODE })

export const configError = usageError

export const notFound = (message: string): CliFailure =>
	new CliFailure({ message, exitCode: NOT_FOUND_EXIT_CODE })

export const networkFailure = (message: string): CliFailure =>
	new CliFailure({ message, exitCode: RETRY_EXIT_CODE })

export const actionRequired = (message: string): CliFailure =>
	new CliFailure({ message, exitCode: ACTION_REQUIRED_EXIT_CODE })

export const interrupted = (message: string): CliFailure =>
	new CliFailure({ message, exitCode: INTERRUPTED_EXIT_CODE })

export const httpFailure = (status: number, message: string): CliFailure => {
	switch (status) {
		case 404:
			return notFound(message)
		case 409:
		case 412:
			return new CliFailure({ message, exitCode: CONFLICT_EXIT_CODE })
		case 401:
		case 403:
			return new CliFailure({ message, exitCode: AUTH_EXIT_CODE })
		case 429:
		case 502:
		case 503:
		case 504:
			return networkFailure(message)
		default:
			return failure(message)
	}
}

export const apiFailure = (status: number, type: string, message: string): CliFailure =>
	httpFailure(status, `API error (${status} ${type}): ${message}`)

const PRINTABLE_REQUEST_ID = /^[\w-]{1,128}$/
export const formatApiErrorEnvelope = (
	error: ApiErrorEnvelope,
	observedStatus?: number,
): CliFailure => {
	const status = observedStatus ?? apiErrorStatus(error)
	const parts: Array<string> = []
	if (Array.isArray(error.accepted) && error.accepted.length > 0) {
		parts.push(`${error.accepted.length} event(s) accepted`)
	}
	if (typeof error.failed_index === "number") {
		parts.push(`failed_index=${error.failed_index}`)
	}
	if (typeof error.unconfirmed_index === "number") {
		parts.push(`unconfirmed_index=${error.unconfirmed_index}`)
	}
	const detail = parts.length > 0 ? ` (${parts.join(", ")})` : ""
	const requestId =
		error.request_id !== undefined && PRINTABLE_REQUEST_ID.test(error.request_id)
			? ` [request_id: ${error.request_id}]`
			: ""
	const refusal = apiFailure(
		status,
		error.error.type,
		`${error.error.message}${detail}${requestId}`,
	)
	return error.error.type === "authentication_error" ? aboutServer(refusal, "refused_key") : refusal
}

const GATEWAY_STATUS_TEXT = new Map([
	[502, "Bad Gateway"],
	[503, "Service Unavailable"],
	[504, "Gateway Timeout"],
])

/** Whether asking again can help: the request got no answer, or the answer was 408, 429 or a 5xx. */
export const isTransientClientError = (error: unknown): boolean =>
	isApiErrorEnvelope(error)
		? isTransientHttpStatus(apiErrorStatus(error))
		: HttpClientError.isHttpClientError(error) && isTransientHttpError(error)

/** Whether a request met a gateway error (502, 503 or 504), which is worth asking again. */
export const isGatewayError = (error: unknown): boolean =>
	HttpClientError.isHttpClientError(error) &&
	(error.reason._tag === "StatusCodeError" ||
		error.reason._tag === "DecodeError" ||
		error.reason._tag === "EmptyBodyError") &&
	GATEWAY_STATUS_TEXT.has(error.reason.response.status)

const REPEAT_WITH_KEY = "try again with the same --idempotency-key."

/** Turns a failed request into the CLI's failure. `ownKey` says that the user gave the write its Idempotency-Key. */
export const formatClientError = (
	error:
		| ApiError
		| HttpClientError.HttpClientError
		| Schema.SchemaError
		| Sse.SseError
		| Sse.Retry
		| CliFailure,
	baseUrl?: string,
	ownKey = false,
): CliFailure => {
	if ("_tag" in error && error._tag === "CliFailure") {
		return error
	}
	if (HttpClientError.isHttpClientError(error)) {
		const reason = error.reason
		if (reason._tag === "StatusCodeError") {
			const { status } = reason.response
			return status < 500
				? aboutServer(
						httpFailure(status, `The server did not answer like a Checkfu API (HTTP ${status}).`),
						"address",
					)
				: httpFailure(status, `HTTP ${status}: ${error.message}`)
		}
		if (reason._tag === "TransportError") {
			return new CliFailure({
				message: `${connectionFailureMessage(reason.cause, reason.methodAndUrl, ownKey)}${ownKey ? ` Then ${REPEAT_WITH_KEY}` : ""}`,
				exitCode: RETRY_EXIT_CODE,
				server: "address",
			})
		}
		if (
			(reason._tag === "DecodeError" || reason._tag === "EmptyBodyError") &&
			reason.response.status >= 400
		) {
			const status = reason.response.status
			const uncertain =
				reason.request.method !== "GET" &&
				reason.request.method !== "HEAD" &&
				(status === 408 || status >= 500)
			const next = !uncertain
				? "; try again."
				: ownKey
					? `; ${REPEAT_WITH_KEY}`
					: `. ${MAY_BE_DONE}`
			return httpFailure(
				status,
				reason._tag === "DecodeError" && reason.description === "undeclared status code"
					? `The API answered HTTP ${status}${GATEWAY_STATUS_TEXT.has(status) ? ` ${GATEWAY_STATUS_TEXT.get(status)}` : ""}${next}`
					: error.message,
			)
		}
		return failure(error.message)
	}
	if (Schema.isSchemaError(error)) {
		return failure(
			baseUrl === undefined
				? `Response validation failed: ${requestSchemaMessage(error)}`
				: `${baseUrl} did not answer like a Checkfu API (${requestSchemaMessage(error)}). Check the URL, including its path, and that this CLI is as new as the deployment.`,
		)
	}
	if ("_tag" in error && error._tag === "SseError") {
		return failure(`Event stream decode failed: ${error.message}`)
	}
	if (Sse.Retry.is(error)) {
		return networkFailure("Event stream requested retry.")
	}
	return formatApiErrorEnvelope(error)
}
