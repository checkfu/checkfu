import { ResourceInputError } from "../ResourceInputError.ts"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import {
	MAX_AGENT_DESCRIPTION_LENGTH,
	MAX_AGENT_NAME_LENGTH,
	MAX_AGENT_SYSTEM_LENGTH,
} from "@checkfu/domain/Agent"
import { MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import {
	MAX_EVENTS_BODY_BYTES,
	MAX_FILE_BYTES,
	MAX_PENDING_USER_MESSAGES,
	MAX_SESSION_BODY_BYTES,
} from "@checkfu/sdk/Limits"
import { MAX_AGENT_TOOLS_TEXT_LENGTH, MAX_MCP_SERVERS_TEXT_LENGTH } from "@checkfu/domain/Mcp"
import {
	MAX_METADATA_KEY_LENGTH,
	MAX_METADATA_PAIRS,
	MAX_METADATA_VALUE_LENGTH,
} from "@checkfu/sdk/Schemas"
import * as ByteSize from "effect/ByteSize"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiError from "effect/http-api/HttpApiError"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerError from "effect/http/HttpServerError"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as Predicate from "effect/Predicate"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import type { unhandled } from "effect/Types"
import * as SchemaAST from "effect/SchemaAST"
import { MAX_ARTIFACT_BODY_BYTES } from "../Artifacts/ArtifactFiles.ts"
import { nearMissQueryName } from "./QueryNames.ts"
import {
	AgentBodyLimit,
	FileBodyLimit,
	ArtifactBodyLimit,
	ERROR_CODES,
	ERRORS,
	EventBatchBodyLimit,
	MemoryBodyLimit,
	OmittableBody,
	SessionBodyLimit,
	RequestId,
	RequestValidation,
	apiError,
	parseHandlerError,
	redactApiErrorEnvelope,
	statusOf,
} from "./Api.ts"
import type { ApiError, ErrorCode, ErrorStatus, HandlerError, HandlerErrorStatus } from "./Api.ts"

export const MAX_REQUEST_BODY_BYTES = 160 * 1024
const ESCAPED_UNIT_BYTES = 6
const ESCAPED_CODE_POINT_BYTES = 2 * ESCAPED_UNIT_BYTES
export const MAX_AGENT_BODY_BYTES =
	(MAX_AGENT_NAME_LENGTH + MAX_AGENT_DESCRIPTION_LENGTH + MAX_AGENT_SYSTEM_LENGTH) *
		ESCAPED_CODE_POINT_BYTES +
	(MAX_MCP_SERVERS_TEXT_LENGTH + MAX_AGENT_TOOLS_TEXT_LENGTH) * ESCAPED_UNIT_BYTES +
	MAX_METADATA_PAIRS *
		(2 * MAX_METADATA_KEY_LENGTH + MAX_METADATA_VALUE_LENGTH) *
		ESCAPED_CODE_POINT_BYTES +
	16 * 1024
const MAX_MEMORY_BODY_BYTES = MAX_MEMORY_CONTENT_BYTES * 6 + 16 * 1024

const errorStatusOfRejection = (status: number): HandlerErrorStatus | undefined => {
	switch (status) {
		case 400:
			return 400
		case 404:
			return 404
		case 409:
			return 409
		case 429:
			return 429
		case 503:
			return 503
		default:
			return undefined
	}
}

const rejectionAnnotationInfo = (err: unknown) => {
	const rejection = Predicate.isObject(err) && "constructor" in err ? err.constructor : undefined
	if (!Schema.isSchema(rejection)) {
		return undefined
	}
	const httpApiStatus = SchemaAST.resolveAt<unknown>("httpApiStatus")(rejection.ast)
	return {
		httpApiStatus: typeof httpApiStatus === "number" ? httpApiStatus : undefined,
		description: SchemaAST.resolveDescription(rejection.ast),
	}
}

export const currentRequestId: Effect.Effect<RequestId> = Effect.flatMap(
	References.CurrentLogAnnotations,
	(annotations) =>
		typeof annotations.request_id === "string" && annotations.request_id.length > 0
			? Effect.succeed(RequestId.make(annotations.request_id))
			: Effect.die(new Error("Missing request_id in log annotations.")),
)

export const toApiError = (err: unknown, request_id: RequestId): HandlerError => {
	if (err instanceof ResourceInputError) {
		const statuses = {
			invalid: 400,
			missing: 404,
			archived: 409,
			corrupt: 500,
			unavailable: 503,
		} as const
		return apiError(statuses[err.kind], err.message, request_id, err.details)
	}
	const handlerError = parseHandlerError(err, request_id)
	if (handlerError !== undefined) {
		return handlerError
	}
	if (Predicate.isTagged(err, "CommandIdReused")) {
		return apiError(409, "Idempotency-Key was already used for a different request.", request_id, {
			code: ERROR_CODES.idempotencyKeyReused,
		})
	}
	const rejection = rejectionAnnotationInfo(err)
	if (rejection !== undefined) {
		const status =
			rejection.httpApiStatus === undefined
				? undefined
				: errorStatusOfRejection(rejection.httpApiStatus)
		if (status !== undefined) {
			return apiError(
				status,
				rejection.description ?? "Request rejected.",
				request_id,
				Predicate.isTagged(err, "SessionAwaitingAction")
					? { code: ERROR_CODES.sessionAwaitingAction }
					: undefined,
			)
		}
	}
	if (Predicate.isTagged(err, "ConsistencyTimeout") || Predicate.isTagged(err, "WaitTimeout")) {
		return apiError(503, "Timed out waiting for view consistency.", request_id)
	}
	return apiError(500, "Internal server error.", request_id)
}

/** A refusal; a 404 without a code is a resource the request named that does not exist. */
export const reject = <S extends ErrorStatus>(
	status: S,
	message: string,
	extra?: Parameters<typeof apiError>[3],
) =>
	Effect.flatMap(currentRequestId, (request_id) =>
		Effect.fail(
			apiError(
				status,
				message,
				request_id,
				status === 404 && extra?.code === undefined
					? { ...extra, code: ERROR_CODES.resourceNotFound }
					: extra,
			),
		),
	)

/** Converts optional time bounds to milliseconds. Equal bounds describe an empty range. */
export const timeRange = (query: {
	readonly from?: DateTime.Utc | undefined
	readonly to?: DateTime.Utc | undefined
}) => {
	const from_ms = query.from === undefined ? undefined : DateTime.toEpochMillis(query.from)
	const to_ms = query.to === undefined ? undefined : DateTime.toEpochMillis(query.to)
	return from_ms !== undefined && to_ms !== undefined && from_ms > to_ms
		? reject(400, "from must not be after to.")
		: Effect.succeed({
				...(from_ms === undefined ? {} : { from_ms }),
				...(to_ms === undefined ? {} : { to_ms }),
			})
}

export const requireEmptyBody = Effect.fnUntraced(function* (
	request: HttpServerRequest.HttpServerRequest,
	message: string,
) {
	const first = yield* request.stream.pipe(
		Stream.filter((chunk) => chunk.byteLength > 0),
		Stream.runHead,
		Effect.catch(() => reject(400, "The request body could not be read.")),
	)
	if (Option.isSome(first)) {
		return yield* reject(400, message)
	}
})

/** Refuses a change to, or use of, a resource that is archived. */
export const rejectArchived = (message: string, resourceId?: string) =>
	reject(409, message, {
		code: ERROR_CODES.resourceArchived,
		...(resourceId === undefined ? {} : { resource_id: resourceId }),
	})

/**
 * Refuses a change made against another version than the current one. `current` is left out when the
 * resource changed while the request ran, so that its version is not known here.
 */
export const rejectStaleVersion = (resource: "Agent" | "Environment", current?: number) => {
	const name = resource.toLowerCase()
	return reject(
		409,
		current === undefined
			? `${resource} version does not match. The ${name} changed during this request; read it and try again.`
			: `${resource} version does not match. The current version is ${current}; read the ${name} and send that version.`,
	)
}

/**
 * Refuses a change to a configuration that is not the expected one: `sent` when the caller's hash does
 * not match, `raced` when another change landed while the request ran.
 */
export const rejectStaleConfiguration = (
	resource: "Vault" | "Memory store",
	id: string,
	cause: "sent" | "raced",
) =>
	reject(
		409,
		cause === "sent"
			? `${resource} ${id}: the configuration changed, so it does not have the configuration_sha256 you sent. Read it and send the hash of what it holds now.`
			: `${resource} ${id}: the configuration changed during this request. Read it and try again.`,
	)

/** Refuses work on a session that takes none any more: an archived one, or one a terminal error ended. */
export const rejectEnded = (
	sessionId: string,
	session: { readonly archived_at: DateTime.Utc | null } | null,
) =>
	session === null || session.archived_at === null
		? reject(409, `Session ${sessionId} is terminated. Create a new session to go on.`)
		: rejectArchived(`Session ${sessionId} is archived. Create a new session to go on.`, sessionId)

export const rejectWorkspaceErasing = (workspaceId: string) =>
	reject(409, `Workspace ${workspaceId} is being erased.`)

/** Refuses a request that would start new work in a workspace its operator paused. */
export const rejectWorkspacePaused = (workspaceId: string) =>
	reject(
		409,
		`Workspace ${workspaceId} is paused and is not starting new work. To resume it, send {"admission":{"new_work":"allowed"}} to POST /v1/workspaces/${workspaceId} with the root key.`,
		{ code: ERROR_CODES.workspacePaused },
	)

/** Refuses a request that would start one more running session than the workspace allows. */
export const rejectConcurrencyLimited = (workspaceId: string, limit: number) =>
	reject(
		429,
		`Workspace ${workspaceId} already runs its limit of ${limit} sessions at once. Retry when a running session goes idle.`,
		{ code: ERROR_CODES.workspaceConcurrencyLimited },
	)

/** Refuses a message when the session's queue behind its running turn is full. */
export const rejectQueueFull = (sessionId: string, queueLength: number | undefined) =>
	reject(
		429,
		`Session ${sessionId} has ${queueLength ?? MAX_PENDING_USER_MESSAGES} messages waiting behind its running turn, the most it holds. Retry when the turn ends.`,
		{ code: ERROR_CODES.sessionQueueFull },
	)

export const present = <A, S extends HandlerErrorStatus>(
	result: Option.Option<A | null>,
	status: S,
	message: string,
	resourceId?: string,
) => {
	const value = Option.getOrNull(result)
	return value === null
		? reject(status, message, resourceId === undefined ? undefined : { resource_id: resourceId })
		: Effect.succeed(value)
}

type Forbidden = (typeof ERRORS)[403]["Type"]
type Handled<E> = Exclude<E, Forbidden>
const isForbidden = Schema.is(ERRORS[403])

/** Answers a handler's failures as API errors. A missing scope found while handling keeps its 403. */
export const handled = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.catchIf(
		effect,
		(error): error is Handled<E> => !isForbidden(error),
		(error) =>
			Effect.flatMap(currentRequestId, (request_id) => {
				const mapped = toApiError(error, request_id)
				return statusOf(mapped) === 500
					? Effect.andThen(
							Effect.logError("Unhandled API failure", redactApiErrorEnvelope(error) ?? error),
							Effect.fail(mapped),
						)
					: Effect.fail(mapped)
			}),
	)

/**
 * What a 503 says about sending the request again; without `retry` it says nothing. `false` stands
 * whatever fails later, and a 429 and every 5xx say it.
 */
export interface RetryHintState {
	retry?: boolean
	after?: number
}

export const RetryHint = Context.Reference<RetryHintState>("@checkfu/api/RetryHint", {
	defaultValue: () => ({}),
})

export const DEFAULT_RETRY_AFTER_SECONDS = 30

export const retryAfterSeconds = (retryAt: number, now: number): number =>
	Math.max(1, Math.ceil((retryAt - now) / 1000))

/** Refuses with 429 and, when the wait is known, says it in the message and in `Retry-After`. */
export const rateLimited = (message: string, retryAt?: number, code?: ErrorCode) =>
	Effect.gen(function* () {
		const extra = code === undefined ? undefined : { code }
		if (retryAt === undefined) {
			return yield* reject(429, message, extra)
		}
		const hint = yield* RetryHint
		const seconds = retryAfterSeconds(retryAt, yield* Clock.currentTimeMillis)
		hint.after = seconds
		return yield* reject(
			429,
			`${message} Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
			extra,
		)
	})

export const retryAfterCommit = (message: string) =>
	Effect.flatMap(RetryHint, (hint) => {
		hint.retry = true
		return reject(
			503,
			`${message} The write was saved: retry with the same Idempotency-Key, or read it back by id.`,
		)
	})

const isViewTimeout = (err: unknown) =>
	Predicate.isTagged(err, "ConsistencyTimeout") || Predicate.isTagged(err, "WaitTimeout")

export const orCommitted =
	<B, E2, R2>(committed: Effect.Effect<B, E2, R2>) =>
	<A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A | B, E | E2, R | R2> =>
		read.pipe(
			Effect.catchDefect((defect) =>
				Effect.andThen(Effect.logError("Read after commit failed", defect), committed),
			),
			Effect.catchIf(isViewTimeout, () => committed),
		)

export const recordedAt = (millis: number) => DateTime.makeUnsafe(millis)

type SettledFailure<E> =
	| { readonly confirmed: true; readonly error: E }
	| { readonly confirmed: false; readonly error: HandlerError }

export const settled = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.result(
		effect.pipe(
			Effect.mapError((error): SettledFailure<E> => ({ confirmed: true, error })),
			Effect.catchDefect((defect) =>
				Effect.andThen(
					Effect.logError("Command failed unexpectedly", defect),
					Effect.flatMap(currentRequestId, (request_id) =>
						Effect.fail<SettledFailure<E>>({
							confirmed: false,
							error: apiError(500, "Internal server error.", request_id),
						}),
					),
				),
			),
		),
	)

export {
	randomId,
	canonicalJsonDigest,
	sha256Json,
	idempotentId,
	idempotentCommandId,
} from "../ResourceIds.ts"

export const reusedKey = reject(409, "Idempotency-Key was already used for a different request.", {
	code: ERROR_CODES.idempotencyKeyReused,
})

export const AgentBodyLimitLive = Layer.succeed(AgentBodyLimit, (httpEffect) =>
	Effect.provideService(
		httpEffect,
		HttpIncomingMessage.MaxBodySize,
		ByteSize.bytes(MAX_AGENT_BODY_BYTES),
	),
)

export const MemoryBodyLimitLive = Layer.succeed(MemoryBodyLimit, (httpEffect) =>
	Effect.provideService(
		httpEffect,
		HttpIncomingMessage.MaxBodySize,
		ByteSize.bytes(MAX_MEMORY_BODY_BYTES),
	),
)

export const SessionBodyLimitLive = Layer.succeed(SessionBodyLimit, (httpEffect) =>
	Effect.provideService(
		httpEffect,
		HttpIncomingMessage.MaxBodySize,
		ByteSize.bytes(MAX_SESSION_BODY_BYTES),
	),
)

export const ARTIFACT_BODY_TOO_LARGE_MESSAGE = `Request body is too large: an artifact takes at most ${MAX_ARTIFACT_BODY_BYTES} bytes. Send large or heavily escaped file content with "encoding": "base64".`

export const EVENTS_BODY_TOO_LARGE_MESSAGE = `Request body is too large: sending events takes at most ${MAX_EVENTS_BODY_BYTES} bytes. Upload a large image with POST /v1/files and send it as "source": {"type": "file", "file_id": ...}.`

const isBodyTooLarge = (defect: unknown): boolean =>
	HttpServerError.isHttpServerError(defect) &&
	defect.reason._tag === "RequestParseError" &&
	defect.reason.reason === "BodyTooLarge"

export const EventBatchBodyLimitLive = Layer.succeed(EventBatchBodyLimit, (httpEffect) =>
	httpEffect.pipe(
		Effect.catchDefect((defect) =>
			isBodyTooLarge(defect)
				? Effect.flatMap(currentRequestId, (requestId) =>
						errorResponse(apiError(413, EVENTS_BODY_TOO_LARGE_MESSAGE, requestId)),
					)
				: Effect.die(defect),
		),
		Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_EVENTS_BODY_BYTES)),
	),
)

export const ArtifactBodyLimitLive = Layer.succeed(ArtifactBodyLimit, (httpEffect) =>
	httpEffect.pipe(
		Effect.catchDefect((defect) =>
			isBodyTooLarge(defect) ? reject(413, ARTIFACT_BODY_TOO_LARGE_MESSAGE) : Effect.die(defect),
		),
		Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_ARTIFACT_BODY_BYTES)),
	),
)

export const FileBodyLimitLive = Layer.succeed(FileBodyLimit, (httpEffect) =>
	httpEffect.pipe(
		Effect.catchDefect((defect) =>
			isBodyTooLarge(defect)
				? reject(413, `A file may be at most ${MAX_FILE_BYTES} bytes.`)
				: Effect.die(defect),
		),
		Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_FILE_BYTES)),
	),
)

const answerSchemaError = (error: HttpApiError.HttpApiSchemaError) => {
	if (error.kind === "Body" || error.kind === "ResponseHeaders") {
		return Effect.andThen(
			Effect.logError("Response encoding failed", error.cause),
			reject(500, "Internal server error."),
		)
	}
	return reject(400, requestSchemaMessage(error.cause))
}

// The endpoint's own failures pass through; a request or answer that does not fit its schema becomes a 400 or 500.
const answerFailure = (
	error: unhandled,
): Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	unhandled | Effect.Error<ReturnType<typeof answerSchemaError>>
> => (HttpApiError.HttpApiSchemaError.is(error) ? answerSchemaError(error) : Effect.fail(error))

const sentQueryNames = (request: HttpServerRequest.HttpServerRequest): ReadonlyArray<string> => {
	const url = HttpServerRequest.toURL(request)
	return Option.isSome(url) ? [...new Set(url.value.searchParams.keys())] : []
}

const readEmptyBodyAsObject = (request: HttpServerRequest.HttpServerRequest) =>
	Object.defineProperty(request, "text", {
		value: Effect.map(request.text, (text) => (text === "" ? "{}" : text)),
	})

export const RequestValidationLive = Layer.succeed(RequestValidation, (httpEffect, options) =>
	Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
		const nearMiss = nearMissQueryName(options.endpoint, sentQueryNames(request))
		if (nearMiss !== undefined) {
			return reject(
				400,
				`Unknown query parameter ${nearMiss.sent}; did you mean ${nearMiss.meant}?`,
			)
		}
		if (Context.get(options.endpoint.annotations, OmittableBody)) {
			readEmptyBodyAsObject(request)
		}
		return httpEffect.pipe(Effect.catch(answerFailure))
	}),
)

const decodeRejection = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			type: Schema.Literal("error"),
			error: Schema.Struct({ type: Schema.String, code: Schema.optionalKey(Schema.String) }),
		}),
	),
)

/** The error a 4xx answer carries. Webhook replies and HTML pages carry none. */
export const rejectionOf = ({ status, body }: HttpServerResponse.HttpServerResponse) =>
	status >= 400 && status < 500 && body._tag === "Uint8Array"
		? Option.map(decodeRejection(new TextDecoder().decode(body.body)), ({ error }) => ({
				type: error.type,
				code: error.code ?? "none",
			}))
		: Option.none()

export const errorResponse = (error: ApiError) =>
	HttpServerResponse.json(error, { status: statusOf(error) }).pipe(Effect.orDie)

export const requestPath = (request: HttpServerRequest.HttpServerRequest): string => {
	const raw = request.url
	if (!raw.startsWith("/")) {
		const parsed = HttpServerRequest.toURL(request)
		if (Option.isSome(parsed)) {
			return parsed.value.pathname
		}
	}
	const queryIndex = raw.indexOf("?")
	const hashIndex = raw.indexOf("#")
	const end =
		queryIndex === -1 ? hashIndex : hashIndex === -1 ? queryIndex : Math.min(queryIndex, hashIndex)
	const target = end === -1 ? raw : raw.slice(0, end)
	return target.length > 0 ? target : "/"
}
