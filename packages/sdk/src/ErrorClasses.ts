import { ERROR_TYPES, isApiErrorCode } from "./ErrorCodes.ts"
import type { ApiErrorCode } from "./ErrorCodes.ts"
import { isJsonObject } from "./JsonParse.ts"
import type { JsonObject } from "./JsonParse.ts"
import { MAX_AUTOMATION_ID_LENGTH } from "./Limits.ts"

type ApiErrorType = (typeof ERROR_TYPES)[keyof typeof ERROR_TYPES]

/** A decoded API error body: `{ type: "error", error: { type, message, code? }, request_id? }`. */
export interface ApiErrorEnvelope {
	readonly type: "error"
	readonly error: {
		readonly type: ApiErrorType
		readonly message: string
		readonly code?: ApiErrorCode
		readonly automation_id?: string
	}
	readonly request_id?: string | undefined
	readonly accepted?: ReadonlyArray<unknown> | undefined
	readonly failed_index?: number | undefined
	readonly unconfirmed_index?: number | undefined
}

const API_ERROR_TYPES: ReadonlySet<unknown> = new Set(Object.values(ERROR_TYPES))
const isApiErrorType = (value: unknown): value is ApiErrorType => API_ERROR_TYPES.has(value)

const isAutomationId = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length <= MAX_AUTOMATION_ID_LENGTH &&
	/^(?!\.\.?$)[^/\\]+$/u.test(value)

interface FieldRead<Value> {
	readonly ok: boolean
	readonly value?: Value
}

const optionalField = <Value>(
	record: JsonObject,
	key: string,
	accepts: (value: unknown) => value is Value,
): FieldRead<Value> => {
	if (!(key in record) || record[key] === undefined) {
		return { ok: true }
	}
	const value = record[key]
	return accepts(value) ? { ok: true, value } : { ok: false }
}

const isString = (value: unknown): value is string => typeof value === "string"
const isFinite = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value)
const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value)

/**
 * Reads an API error body. Malformed error codes and automation IDs are dropped; any
 * other shape mismatch means the value is not an API error body.
 */
export const parseApiErrorEnvelope = (value: unknown): ApiErrorEnvelope | undefined => {
	if (!isJsonObject(value) || value["type"] !== "error" || !isJsonObject(value["error"])) {
		return undefined
	}
	const error = value["error"]
	const type = error["type"]
	const message = error["message"]
	if (!isApiErrorType(type) || typeof message !== "string") {
		return undefined
	}
	const requestId = optionalField(value, "request_id", isString)
	const accepted = optionalField(value, "accepted", isList)
	const failedIndex = optionalField(value, "failed_index", isFinite)
	const unconfirmedIndex = optionalField(value, "unconfirmed_index", isFinite)
	if (!requestId.ok || !accepted.ok || !failedIndex.ok || !unconfirmedIndex.ok) {
		return undefined
	}
	const code = error["code"]
	const automationId = error["automation_id"]
	return {
		type: "error",
		error: {
			type,
			message,
			...(isApiErrorCode(code) ? { code } : {}),
			...(isAutomationId(automationId) ? { automation_id: automationId } : {}),
		},
		...(requestId.value === undefined ? {} : { request_id: requestId.value }),
		...(accepted.value === undefined ? {} : { accepted: accepted.value }),
		...(failedIndex.value === undefined ? {} : { failed_index: failedIndex.value }),
		...(unconfirmedIndex.value === undefined ? {} : { unconfirmed_index: unconfirmedIndex.value }),
	}
}

/** True for a well-formed API error body whose code and automation ID, when present, are valid. */
export const isApiErrorEnvelope = (value: unknown): value is ApiErrorEnvelope => {
	if (
		parseApiErrorEnvelope(value) === undefined ||
		!isJsonObject(value) ||
		!isJsonObject(value["error"])
	) {
		return false
	}
	const { code, automation_id } = value["error"]
	return (
		(code === undefined || isApiErrorCode(code)) &&
		(automation_id === undefined || isAutomationId(automation_id))
	)
}

export type ApiErrorBody = ApiErrorEnvelope | string | undefined

export interface TaggedErrorArgs {
	readonly message?: string | undefined
	readonly cause?: unknown
}

// The fields each error was made with, kept off the instance so they do not show up twice.
const errorArgs = new WeakMap<Error, TaggedErrorArgs>()

/**
 * An `Error` with a `_tag` and a JSON form that keeps the fields it was made with. Subclasses
 * declare the fields they read.
 */
/** An error made by {@link TaggedError}. */
export interface TaggedErrorInstance<Tag extends string> extends Error {
	readonly _tag: Tag
	/** The fields the error was made with, and its own. */
	toJSON(): TaggedErrorArgs & { readonly _tag: Tag }
}

/** The class {@link TaggedError} returns; subclasses pass the fields they take. */
export interface TaggedErrorConstructor<Tag extends string> {
	new <Args extends TaggedErrorArgs>(args: Args): TaggedErrorInstance<Tag>
}

export const TaggedError = <const Tag extends string>(tag: Tag): TaggedErrorConstructor<Tag> => {
	class Base<Args extends TaggedErrorArgs> extends Error {
		readonly _tag: Tag = tag

		constructor(args: Args) {
			super(args.message, args.cause === undefined ? undefined : { cause: args.cause })
			Object.assign(this, args)
			errorArgs.set(this, args)
		}

		toJSON() {
			return Object.assign({}, errorArgs.get(this), this)
		}
	}
	Base.prototype.name = tag
	return Base
}

export interface ApiStatusErrorFields<Status extends number = number> {
	readonly status: Status
	readonly message: string
	readonly errorType?: string | undefined
	readonly requestId?: string | undefined
	readonly headers?: Headers | undefined
	readonly body?: ApiErrorBody
	readonly accepted?: ReadonlyArray<unknown> | undefined
	readonly failedIndex?: number | undefined
	readonly unconfirmedIndex?: number | undefined
}

/** An error for an HTTP status the API answered with. */
export interface ApiStatusErrorInstance<Tag extends string, Status extends number>
	extends TaggedErrorInstance<Tag>, ApiStatusErrorFields<Status> {
	readonly message: string
	/** The same as `requestId`. */
	readonly requestID: string | undefined
	/** Why the API refused, such as `idempotency_key_reused`. A newer server can send others. */
	readonly code: ApiErrorCode | undefined
	/** The same as `body`. */
	readonly error: ApiErrorBody
	/** Whether sending the request again may succeed. */
	readonly retryable: boolean
}

/** The class an API status error extends. */
export interface ApiStatusErrorConstructor<Tag extends string, Status extends number> {
	new (args: ApiStatusErrorFields<Status>): ApiStatusErrorInstance<Tag, Status>
}

const ApiStatusError = <const Tag extends string, Status extends number>(
	tag: Tag,
	retryable: (status: Status) => boolean,
): ApiStatusErrorConstructor<Tag, Status> =>
	class extends TaggedError(tag)<ApiStatusErrorFields<Status>> {
		declare readonly status: Status
		declare readonly message: string
		declare readonly errorType?: string | undefined
		declare readonly requestId?: string | undefined
		declare readonly headers?: Headers | undefined
		declare readonly body?: ApiErrorBody
		declare readonly accepted?: ReadonlyArray<unknown> | undefined
		declare readonly failedIndex?: number | undefined
		declare readonly unconfirmedIndex?: number | undefined

		get requestID(): string | undefined {
			return this.requestId
		}
		get error(): ApiErrorBody {
			return this.body
		}
		get code(): ApiErrorCode | undefined {
			return typeof this.body === "object" ? this.body.error.code : undefined
		}
		get retryable(): boolean {
			return retryable(this.status)
		}
	}

const always = () => true
const never = () => false

export class BadRequestError extends ApiStatusError<"BadRequestError", 400>(
	"BadRequestError",
	never,
) {}
export class AuthenticationError extends ApiStatusError<"AuthenticationError", 401>(
	"AuthenticationError",
	never,
) {}
export class PermissionDeniedError extends ApiStatusError<"PermissionDeniedError", 403>(
	"PermissionDeniedError",
	never,
) {}
export class NotFoundError extends ApiStatusError<"NotFoundError", 404>("NotFoundError", never) {}
export class ConflictError extends ApiStatusError<"ConflictError", 409>("ConflictError", never) {}
export class PayloadTooLargeError extends ApiStatusError<"PayloadTooLargeError", 413>(
	"PayloadTooLargeError",
	never,
) {}
export class UnsupportedMediaTypeError extends ApiStatusError<"UnsupportedMediaTypeError", 415>(
	"UnsupportedMediaTypeError",
	never,
) {}
export class UnprocessableEntityError extends ApiStatusError<"UnprocessableEntityError", 422>(
	"UnprocessableEntityError",
	never,
) {}
export class RateLimitError extends ApiStatusError<"RateLimitError", 429>(
	"RateLimitError",
	always,
) {}
export class InternalServerError extends ApiStatusError<"InternalServerError", number>(
	"InternalServerError",
	always,
) {}
export class ServiceUnavailableError extends ApiStatusError<"ServiceUnavailableError", 503>(
	"ServiceUnavailableError",
	always,
) {}
export class UnexpectedStatusError extends ApiStatusError<"UnexpectedStatusError", number>(
	"UnexpectedStatusError",
	(status) => status === 408,
) {}

const isTagged = (value: unknown, tag: string): boolean =>
	typeof value === "object" && value !== null && "_tag" in value && value._tag === tag

export class APIConnectionError extends TaggedError("APIConnectionError")<{
	readonly message: string
	readonly cause?: unknown
	readonly transient?: boolean | undefined
}> {
	declare readonly transient?: boolean | undefined

	static override [Symbol.hasInstance](
		value: unknown,
	): value is APIConnectionError | APIConnectionTimeoutError {
		return isTagged(value, "APIConnectionError") || isTagged(value, "APIConnectionTimeoutError")
	}
	get status(): undefined {
		return undefined
	}
	get code(): undefined {
		return undefined
	}
	get requestId(): undefined {
		return undefined
	}
	get headers(): undefined {
		return undefined
	}
	get retryable(): boolean {
		return this.transient !== false
	}
}

export class APIConnectionTimeoutError extends TaggedError("APIConnectionTimeoutError")<{
	readonly message: string
	readonly cause?: unknown
}> {
	get status(): undefined {
		return undefined
	}
	get code(): undefined {
		return undefined
	}
	get requestId(): undefined {
		return undefined
	}
	get headers(): undefined {
		return undefined
	}
	get retryable(): boolean {
		return true
	}
}

export class APIUserAbortError extends TaggedError("APIUserAbortError")<{
	readonly message: string
	readonly cause?: unknown
}> {
	get status(): undefined {
		return undefined
	}
	get code(): undefined {
		return undefined
	}
	get requestId(): undefined {
		return undefined
	}
	get headers(): undefined {
		return undefined
	}
	get retryable(): boolean {
		return false
	}
}

export class PaginationCursorCycleError extends TaggedError("PaginationCursorCycleError")<{
	readonly message: string
}> {
	get retryable(): boolean {
		return false
	}
}

export class CheckfuConfigError extends TaggedError("CheckfuConfigError")<{
	readonly message: string
	readonly cause?: unknown
}> {
	get retryable(): boolean {
		return false
	}
}

export type CheckfuApiStatusError =
	| BadRequestError
	| AuthenticationError
	| PermissionDeniedError
	| NotFoundError
	| ConflictError
	| PayloadTooLargeError
	| UnsupportedMediaTypeError
	| UnprocessableEntityError
	| RateLimitError
	| InternalServerError
	| ServiceUnavailableError
	| UnexpectedStatusError

export type CheckfuApiError =
	| CheckfuApiStatusError
	| APIConnectionError
	| APIConnectionTimeoutError
	| APIUserAbortError

export type CheckfuSdkError = CheckfuApiError | PaginationCursorCycleError | CheckfuConfigError

const API_STATUS_ERROR_TAGS = new Set<string>([
	"BadRequestError",
	"AuthenticationError",
	"PermissionDeniedError",
	"NotFoundError",
	"ConflictError",
	"PayloadTooLargeError",
	"UnsupportedMediaTypeError",
	"UnprocessableEntityError",
	"RateLimitError",
	"InternalServerError",
	"ServiceUnavailableError",
	"UnexpectedStatusError",
])

const API_ERROR_TAGS = new Set<string>([
	...API_STATUS_ERROR_TAGS,
	"APIConnectionError",
	"APIConnectionTimeoutError",
	"APIUserAbortError",
])

const SDK_ERROR_TAGS = new Set<string>([
	...API_ERROR_TAGS,
	"PaginationCursorCycleError",
	"CheckfuConfigError",
])

const hasTagIn = (tags: ReadonlySet<string>, value: unknown): boolean =>
	typeof value === "object" &&
	value !== null &&
	"_tag" in value &&
	typeof value._tag === "string" &&
	tags.has(value._tag)

/** An HTTP error response: the error carries its status, headers and body. */
export const isAPIStatusError = (value: unknown): value is CheckfuApiStatusError =>
	hasTagIn(API_STATUS_ERROR_TAGS, value)

/** A failed API request: an HTTP error response, or a connection failure, timeout or abort. */
export const isAPIError = (value: unknown): value is CheckfuApiError =>
	hasTagIn(API_ERROR_TAGS, value)

export const isCheckfuError = (value: unknown): value is CheckfuSdkError =>
	hasTagIn(SDK_ERROR_TAGS, value)

/** The SDK's base error: every error the SDK raises is an instance. */
export class CheckfuError extends Error {
	override readonly name: string = "CheckfuError"
	readonly _tag: string = "CheckfuError"

	static override [Symbol.hasInstance](value: unknown): value is CheckfuSdkError | CheckfuError {
		return (
			isCheckfuError(value) ||
			isTagged(value, "WebhookVerificationError") ||
			(typeof value === "object" &&
				value !== null &&
				Object.prototype.isPrototypeOf.call(CheckfuError.prototype, value))
		)
	}
}

export class APIError extends CheckfuError {
	readonly status: number | undefined = undefined
	readonly errorType: string | undefined = undefined
	readonly code: ApiErrorCode | undefined = undefined
	readonly requestId: string | undefined = undefined
	readonly headers: Headers | undefined = undefined
	readonly body: ApiErrorBody = undefined
	readonly accepted: ReadonlyArray<unknown> | undefined = undefined
	readonly failedIndex: number | undefined = undefined
	readonly unconfirmedIndex: number | undefined = undefined

	get requestID(): string | undefined {
		return this.requestId
	}

	get error(): ApiErrorBody {
		return this.body
	}

	static override [Symbol.hasInstance](value: unknown): value is CheckfuApiError {
		return isAPIError(value)
	}
}

export const isTransientHttpStatus = (status: number): boolean =>
	status === 408 || status === 429 || status >= 500

export interface ApiStatusErrorOptions {
	readonly errorType?: string | undefined
	readonly requestId?: string | undefined
	readonly headers?: Readonly<Record<string, string>> | undefined
	readonly body?: ApiErrorBody
	readonly accepted?: ReadonlyArray<unknown> | undefined
	readonly failedIndex?: number | undefined
	readonly unconfirmedIndex?: number | undefined
}

const buildApiStatusFields = (
	status: number,
	message: string,
	options?: ApiStatusErrorOptions,
) => ({
	status,
	message,
	...(options?.errorType === undefined ? {} : { errorType: options.errorType }),
	...(options?.requestId === undefined ? {} : { requestId: options.requestId }),
	...(options?.headers === undefined ? {} : { headers: new Headers(options.headers) }),
	...(options?.body === undefined ? {} : { body: options.body }),
	...(options?.accepted === undefined ? {} : { accepted: options.accepted }),
	...(options?.failedIndex === undefined ? {} : { failedIndex: options.failedIndex }),
	...(options?.unconfirmedIndex === undefined
		? {}
		: { unconfirmedIndex: options.unconfirmedIndex }),
})

export const makeApiStatusError = (
	status: number,
	message: string,
	options?: ApiStatusErrorOptions,
): CheckfuApiStatusError => {
	const base = buildApiStatusFields(status, message, options)
	switch (status) {
		case 400:
			return new BadRequestError({ ...base, status: 400 })
		case 401:
			return new AuthenticationError({ ...base, status: 401 })
		case 403:
			return new PermissionDeniedError({ ...base, status: 403 })
		case 404:
			return new NotFoundError({ ...base, status: 404 })
		case 409:
			return new ConflictError({ ...base, status: 409 })
		case 413:
			return new PayloadTooLargeError({ ...base, status: 413 })
		case 415:
			return new UnsupportedMediaTypeError({ ...base, status: 415 })
		case 422:
			return new UnprocessableEntityError({ ...base, status: 422 })
		case 429:
			return new RateLimitError({ ...base, status: 429 })
		case 503:
			return new ServiceUnavailableError({ ...base, status: 503 })
		default:
			if (status >= 500) {
				return new InternalServerError(base)
			}
			return new UnexpectedStatusError(base)
	}
}

const STATUS_OF_ERROR_TYPE: ReadonlyMap<unknown, number> = new Map(
	Object.entries(ERROR_TYPES)
		.filter(([status]) => status !== "406")
		.map(([status, type]) => [type, Number(status)]),
)

/** The HTTP status an API error type stands for, defaulting to 500. */
export const statusOfApiErrorType = (type: string): number => STATUS_OF_ERROR_TYPE.get(type) ?? 500

export const fromApiErrorEnvelope = (
	envelope: ApiErrorEnvelope,
	options?: {
		readonly status?: number | undefined
		readonly headers?: Readonly<Record<string, string>> | undefined
	},
): CheckfuApiStatusError => {
	const status = options?.status ?? statusOfApiErrorType(envelope.error.type)
	const requestId =
		envelope.request_id ?? options?.headers?.["request-id"] ?? options?.headers?.["x-request-id"]
	return makeApiStatusError(status, envelope.error.message, {
		errorType: envelope.error.type,
		requestId,
		headers: options?.headers,
		body: envelope,
		accepted: envelope.accepted,
		failedIndex: envelope.failed_index,
		unconfirmedIndex: envelope.unconfirmed_index,
	})
}
