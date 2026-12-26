import type { ApiError } from "@checkfu/sdk/Api"
import {
	apiErrorStatus,
	isApiErrorEnvelope,
	isLostConnection,
	isTransientHttpError,
	isTransientHttpStatus,
} from "@checkfu/sdk/Errors"
import type { ApiErrorEnvelope } from "@checkfu/sdk/Errors"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import { connectionFailureMessage, MAY_BE_DONE } from "@checkfu/sdk/Transport"
import * as Data from "effect/Data"
import * as Sse from "effect/encoding/Sse"
import * as HttpClientError from "effect/http/HttpClientError"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Predicate from "effect/Predicate"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"

export {
	apiErrorStatus,
	isApiErrorEnvelope,
	isLostConnection,
	isTransientHttpError,
	isTransientHttpStatus,
}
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
	readonly server?: "address" | "address_of_write" | "refused_key"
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

export const isWrite = ({ method }: HttpClientRequest.HttpClientRequest): boolean =>
	method !== "GET" && method !== "HEAD"

/** Whether a write got a good status with an answer that is not the API's. */
export const isUnreadWrite = (error: unknown): boolean =>
	HttpClientError.isHttpClientError(error) &&
	(error.reason._tag === "DecodeError" || error.reason._tag === "EmptyBodyError") &&
	!isLostConnection(error.reason) &&
	error.reason.response.status >= 200 &&
	error.reason.response.status < 300 &&
	isWrite(error.reason.request)

export const stoppedWriteMessage = ({ method, url }: HttpClientRequest.HttpClientRequest): string =>
	`Stopped before the server answered (${method} ${url}). ${MAY_BE_DONE}`

const REPEAT_WITH_KEY = "try again with the same --idempotency-key."

/** The failure for an error status whose body says nothing the CLI can read, as a gateway or another site sends. */
const unexplainedStatus = (
	request: HttpClientRequest.HttpClientRequest,
	status: number,
	ownKey: boolean,
): CliFailure => {
	if (!isTransientHttpStatus(status)) {
		return aboutServer(
			httpFailure(status, `The server did not answer like a Checkfu API (HTTP ${status}).`),
			"address",
		)
	}
	const name = GATEWAY_STATUS_TEXT.get(status)
	const mayBeDone = isWrite(request) && status !== 429
	const next = !mayBeDone ? "; try again." : ownKey ? `; ${REPEAT_WITH_KEY}` : `. ${MAY_BE_DONE}`
	return httpFailure(
		status,
		`The API answered HTTP ${status}${name === undefined ? "" : ` ${name}`}${next}`,
	)
}

/** The cause of a request that the server left without any answer for as long as the CLI waits. */
export class NoAnswer extends Data.TaggedError("NoAnswer")<{ readonly waited: string }> {}

const isNoAnswerCause = (cause: unknown): cause is NoAnswer => Predicate.isTagged(cause, "NoAnswer")

export const isNoAnswer = (error: unknown): boolean =>
	HttpClientError.isHttpClientError(error) && isNoAnswerCause(error.reason.cause)

/** What to say when a request got no answer. `safeToRepeat` leaves out the warning about a write. */
export const unansweredMessage = (
	{
		cause,
		methodAndUrl,
		request,
	}: Pick<HttpClientError.TransportError, "cause" | "methodAndUrl" | "request">,
	safeToRepeat: boolean,
): string => {
	if (!isNoAnswerCause(cause)) {
		return connectionFailureMessage(cause, methodAndUrl, safeToRepeat)
	}
	const mayBeDone = !safeToRepeat && isWrite(request)
	return `The server did not answer within ${cause.waited} (${methodAndUrl}). Check the address and your network.${mayBeDone ? ` ${MAY_BE_DONE}` : ""}`
}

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
		if (Predicate.isTagged(reason.cause, "CheckfuConfigError")) {
			return configError(reason.description ?? error.message)
		}
		if (isLostConnection(reason)) {
			const said = unansweredMessage(reason, ownKey)
			return new CliFailure({
				message: `${said}${ownKey ? ` Then ${REPEAT_WITH_KEY}` : ""}`,
				exitCode: RETRY_EXIT_CODE,
				...(reason._tag === "TransportError"
					? { server: said.endsWith(MAY_BE_DONE) ? "address_of_write" : "address" }
					: {}),
			})
		}
		if ("response" in reason && reason.response.status >= 400) {
			return unexplainedStatus(reason.request, reason.response.status, ownKey)
		}
		if (isUnreadWrite(error)) {
			const why = reason.description === undefined ? "" : `: ${reason.description}`
			return aboutServer(
				failure(
					`The server answered, but not like a Checkfu API (${reason.methodAndUrl}${why}). Check the URL, including its path, and that this CLI is as new as the deployment. ${ownKey ? `Then ${REPEAT_WITH_KEY}` : MAY_BE_DONE}`,
				),
				ownKey ? "address" : "address_of_write",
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
