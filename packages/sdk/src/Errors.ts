import { requestSchemaMessage } from "./RequestFields.ts"
import * as HttpClientError from "effect/http/HttpClientError"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import {
	APIConnectionError,
	fromApiErrorEnvelope,
	isCheckfuError,
	isTransientHttpStatus,
	makeApiStatusError,
	parseApiErrorEnvelope,
	statusOfApiErrorType,
} from "./ErrorClasses.ts"
import type { ApiErrorEnvelope, CheckfuConfigError, CheckfuSdkError } from "./ErrorClasses.ts"
import { connectionFailureMessage } from "./TransportCore.ts"

export * from "./ErrorClasses.ts"

export const decodeApiErrorEnvelope = (value: unknown): Option.Option<ApiErrorEnvelope> =>
	Option.fromUndefinedOr(parseApiErrorEnvelope(value))

export const apiErrorStatus = (error: ApiErrorEnvelope): number =>
	statusOfApiErrorType(error.error.type)

/** The cause of a request that was not sent because of one of its headers. */
const isRefusedHeader = (cause: unknown): cause is CheckfuConfigError =>
	Predicate.isTagged(cause, "CheckfuConfigError")

/** A request that lost its connection: before an answer, or while the body of a good one was read. */
export const isLostConnection = (reason: HttpClientError.HttpClientErrorReason): boolean =>
	(reason._tag === "TransportError" && !isRefusedHeader(reason.cause)) ||
	(reason._tag === "DecodeError" &&
		reason.cause !== undefined &&
		!(reason.cause instanceof SyntaxError) &&
		reason.response.status >= 200 &&
		reason.response.status < 300)

export const isTransientHttpError = (error: HttpClientError.HttpClientError): boolean => {
	const reason = error.reason
	if (isLostConnection(reason)) {
		return true
	}
	if (
		reason._tag === "StatusCodeError" ||
		reason._tag === "DecodeError" ||
		reason._tag === "EmptyBodyError"
	) {
		return isTransientHttpStatus(reason.response.status)
	}
	return false
}

export const mapRawClientError = (
	error: unknown,
	headers?: Readonly<Record<string, string>>,
	safeToRepeat = false,
): CheckfuSdkError => {
	if (isCheckfuError(error)) {
		return error
	}
	const envelope = parseApiErrorEnvelope(error)
	if (envelope !== undefined) {
		return fromApiErrorEnvelope(envelope, headers === undefined ? undefined : { headers })
	}
	if (HttpClientError.isHttpClientError(error)) {
		const reason = error.reason
		if (isRefusedHeader(reason.cause)) {
			return reason.cause
		}
		if (
			reason._tag === "StatusCodeError" ||
			((reason._tag === "DecodeError" || reason._tag === "EmptyBodyError") &&
				(reason.response.status < 200 || reason.response.status >= 300))
		) {
			const responseHeaders = reason.response.headers
			return makeApiStatusError(
				reason.response.status,
				`HTTP ${reason.response.status}: ${error.message}`,
				{
					headers: responseHeaders,
					requestId: responseHeaders["request-id"] ?? responseHeaders["x-request-id"],
				},
			)
		}
		// The cause is the network's own error, as in the Promise client.
		return new APIConnectionError({
			message: isLostConnection(reason)
				? connectionFailureMessage(reason.cause, reason.methodAndUrl, safeToRepeat)
				: error.message,
			cause: reason.cause,
		})
	}
	if (Schema.isSchemaError(error)) {
		return new APIConnectionError({
			message: `Response validation failed: ${requestSchemaMessage(error)}`,
			cause: error,
			transient: false,
		})
	}
	if (Predicate.isTagged(error, "SseError")) {
		const msg =
			"message" in error && typeof error.message === "string"
				? error.message
				: "SSE decoding failed"
		return new APIConnectionError({
			message: `Event stream decode failed: ${msg}`,
			cause: error,
			transient: false,
		})
	}
	if (error instanceof Error) {
		return new APIConnectionError({
			message: error.message,
			cause: error,
		})
	}
	return new APIConnectionError({
		message: String(error),
		cause: error,
	})
}
