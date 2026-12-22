import {
	MAX_AGENT_DESCRIPTION_LENGTH,
	MAX_AGENT_NAME_LENGTH,
	MAX_AGENT_SYSTEM_LENGTH,
} from "@checkfu/domain/Agent"
import { MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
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
import * as Digest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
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
import { Metrics, commandRejectionOf } from "../Metrics.ts"
import { nearMissQueryName } from "./QueryNames.ts"
import {
	AgentBodyLimit,
	FileBodyLimit,
	ArtifactBodyLimit,
	ERROR_CODES,
	EventBatchBodyLimit,
	MemoryBodyLimit,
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
export const MAX_MEMORY_BODY_BYTES = MAX_MEMORY_CONTENT_BYTES * 6 + 16 * 1024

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

/** Refuses a request that would start new work in a workspace its operator paused. */
export const rejectWorkspacePaused = (workspaceId: string) =>
	reject(409, `Workspace ${workspaceId} is paused and is not starting new work.`, {
		code: ERROR_CODES.workspacePaused,
	})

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

export const recordCommandRejection = (error: unknown): Effect.Effect<void> => {
	const rejected = commandRejectionOf(error)
	return rejected === undefined
		? Effect.void
		: Effect.flatMap(Metrics, (metrics) => metrics.commandRejected(rejected))
}

export const handled = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, HandlerError, R> =>
	effect.pipe(
		Effect.tapError(recordCommandRejection),
		Effect.catch((error) =>
			Effect.flatMap(currentRequestId, (request_id) => {
				const mapped = toApiError(error, request_id)
				return statusOf(mapped) === 500
					? Effect.andThen(
							Effect.logError("Unhandled API failure", redactApiErrorEnvelope(error) ?? error),
							Effect.fail(mapped),
						)
					: Effect.fail(mapped)
			}),
		),
	)

export type WriteResourceType =
	| "agent"
	| "environment"
	| "session"
	| "automation"
	| "artifact"
	| "artifact_version"
	| "vault"
	| "vault_credential"
	| "webhook"
	| "memory_store"
	| "memory"

export interface RetryHintState {
	retry: boolean
	after?: number
}

export const RetryHint = Context.Reference<RetryHintState>("@checkfu/api/RetryHint", {
	defaultValue: () => ({ retry: false }),
})

export const DEFAULT_RETRY_AFTER_SECONDS = 30

export const retryAfterSeconds = (retryAt: number, now: number): number =>
	Math.max(1, Math.ceil((retryAt - now) / 1000))

export const rateLimited = (message: string, retryAt?: number, code?: ErrorCode) =>
	Effect.gen(function* () {
		if (retryAt !== undefined) {
			const hint = yield* RetryHint
			hint.after = retryAfterSeconds(retryAt, yield* Clock.currentTimeMillis)
		}
		return yield* reject(429, message, code === undefined ? undefined : { code })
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

export const bestEffortAfterCommit = <A, E, R>(
	read: Effect.Effect<A, E, R>,
): Effect.Effect<void, E, R> =>
	read.pipe(
		Effect.asVoid,
		Effect.catchDefect((defect) => Effect.logError("Read after commit failed", defect)),
		Effect.catchIf(Predicate.isTagged("ConsistencyTimeout"), () => Effect.void),
	)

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

export const commitForStream = (
	commits: ReadonlyArray<{ readonly stream: string; readonly version: number }>,
	stream: string,
) => commits.find((commit) => commit.stream === stream)

const utf8Encoder = new TextEncoder()

export const randomId = (random: SecureRandom.SecureRandom["Service"], prefix: string) =>
	Effect.map(random.randomBytes(12), (bytes) => `${prefix}_${Hex.encode(bytes)}`)

export const canonicalJsonDigest = (digest: Digest.Digest["Service"], value: unknown) =>
	digest.digestHex(Digest.sha256, utf8Encoder.encode(canonicalJson(value)))

export const sha256Json = (
	digest: Digest.Digest["Service"],
	value: unknown,
): Effect.Effect<string> =>
	digest.digestHex(Digest.sha256, utf8Encoder.encode(JSON.stringify(value)))

export const idempotentId = (
	digest: Digest.Digest["Service"],
	prefix: string,
	scope: ReadonlyArray<unknown>,
): Effect.Effect<string> => Effect.map(sha256Json(digest, scope), (hash) => `${prefix}_${hash}`)

export const idempotentCommandId = (
	digest: Digest.Digest["Service"],
	prefix: string,
	scope: ReadonlyArray<unknown>,
): Effect.Effect<string> => Effect.map(sha256Json(digest, scope), (hash) => `${prefix}:${hash}`)

export const reusedKey = reject(409, "Idempotency-Key was already used for a different request.", {
	code: ERROR_CODES.idempotencyKeyReused,
})

export const verifyIdempotencyClaim = (
	events: ReadonlyArray<{ readonly _tag: string; readonly fingerprint?: string }>,
	tag: string,
	fingerprint: string,
	conflict = reusedKey,
) =>
	events.some((event) => event._tag === tag && event.fingerprint === fingerprint)
		? Effect.void
		: conflict

export const readExisting = <S, E1, R1, E2, R2, E3, R3>(options: {
	readonly current: Effect.Effect<Option.Option<S | null>, E1, R1>
	readonly missing: Effect.Effect<void, E2, R2>
	readonly projected: Effect.Effect<S | null, E3, R3>
	readonly missingFirst?: boolean
}) =>
	Effect.gen(function* () {
		if (options.missingFirst === true) {
			yield* options.missing
		}
		const found = Option.getOrNull(yield* options.current)
		if (found !== null) {
			return found
		}
		yield* options.missing
		const projected = yield* options.projected.pipe(Effect.tapError(() => options.missing))
		return projected ?? (yield* Effect.die(new Error("A view wait matched no row.")))
	})

export const archiveAndRead = <Receipt, S, E1, R1, E2, R2, E3, R3>(
	id: string,
	label: string,
	archive: Effect.Effect<Receipt, E1, R1>,
	read: (receipt: Receipt) => Effect.Effect<Option.Option<S | null>, E2, R2>,
	committed: Effect.Effect<S, E3, R3>,
) =>
	Effect.gen(function* () {
		const result = yield* read(yield* archive).pipe(orCommitted(Effect.asSome(committed)))
		return yield* present(result, 404, `${label} ${id} not found.`, id)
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

export const ARTIFACT_BODY_TOO_LARGE_MESSAGE =
	'Request body is too large. Send large or heavily escaped file content with "encoding": "base64".'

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
	return reject(400, error.cause.message)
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

export const RequestValidationLive = Layer.succeed(RequestValidation, (httpEffect, options) =>
	Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
		const nearMiss = nearMissQueryName(options.endpoint, sentQueryNames(request))
		return nearMiss === undefined
			? httpEffect.pipe(Effect.catch(answerFailure))
			: reject(400, `Unknown query parameter ${nearMiss.sent}; did you mean ${nearMiss.meant}?`)
	}),
)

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
