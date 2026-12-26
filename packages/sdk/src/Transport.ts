import { joinBytes } from "./JoinBytes.ts"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Fiber from "effect/Fiber"
import * as Queue from "effect/Queue"
import type * as Cause from "effect/Cause"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import {
	CheckfuConfigError,
	decodeApiErrorEnvelope,
	fromApiErrorEnvelope,
	makeApiStatusError,
} from "./Errors.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import {
	DEFAULT_API_URL,
	checkDefaultHeaders,
	checkWorkspaceId,
	errorBodyLine,
	idempotencyKeyRefusal,
	makeHeaders,
	makeLogger,
	isRedirectStatus,
	keyFunctionAnswerError,
	parseNormalizedApiUrl,
	toHeaderMap,
} from "./TransportCore.ts"
import type {
	HeaderMap,
	HeadersLike,
	KeyOptions,
	LogLevel,
	Logger,
	NormalizeApiUrlOptions,
} from "./TransportCore.ts"

export {
	DEFAULT_API_URL,
	DEFAULT_MAX_RETRIES,
	DEFAULT_TIMEOUT_MS,
	MAY_BE_DONE,
	computeRetryDelayMs,
	connectionFailureMessage,
	isRedirectStatus,
	lookupHeader,
	mergeHeaderMaps,
	parseNormalizedApiUrl,
	parseRetryAfterMs,
	shouldRetryError,
	snapshotHeaders,
	toHeaderMap,
	validatePathSegment,
	withWorkspaceHeader,
} from "./TransportCore.ts"
export type {
	FetchRequestOptions,
	HeaderMap,
	HeadersLike,
	LogLevel,
	Logger,
	NormalizeApiUrlOptions,
	RetrySafety,
} from "./TransportCore.ts"

export type ReplayRequest = () => Effect.Effect<
	HttpClientResponse.HttpClientResponse,
	HttpClientError.HttpClientError
>

export interface PerRequestTransportMeta {
	readonly scope?: Scope.Scope
	readonly headers?: HeadersLike | undefined
	readonly onReplay?: ((replay: ReplayRequest) => void) | undefined
	readonly onRequest?: ((method: string) => void) | undefined
	readonly onResponse?: ((response: HttpClientResponse.HttpClientResponse) => void) | undefined
}

export const CurrentRequestTransportMeta = Context.Reference<PerRequestTransportMeta | undefined>(
	"@checkfu/sdk/CurrentRequestTransportMeta",
	{ defaultValue: () => undefined },
)

export const cancelResponseBody = (
	response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<void> => {
	const webResponse = HttpClientResponse.toWeb(response)
	if (Option.isSome(webResponse) && webResponse.value.body !== null) {
		const body = webResponse.value.body
		return Effect.sync(() => {
			void body.cancel().catch(() => undefined)
		})
	}
	return Effect.void
}

const uncoupledBody = (body: ReadableStream<Uint8Array>) => {
	const reader = body.getReader()
	let active = true
	const release = () => {
		active = false
		reader.releaseLock()
	}
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const next = await reader.read()
					if (!active) {
						return
					}
					if (next.done) {
						release()
						controller.close()
					} else {
						controller.enqueue(next.value)
					}
				} catch (error) {
					if (active) {
						release()
						controller.error(error)
					}
				}
			},
			cancel(reason: unknown) {
				if (active) {
					void reader.cancel(reason).catch(() => undefined)
					release()
				}
			},
		},
		{ highWaterMark: 0 },
	)
}

const uncoupledStream = <A, E>(source: Stream.Stream<A, E>): Stream.Stream<A, E> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const chunks = yield* Queue.bounded<A, E | Cause.Done>(1)
			const produce = Effect.scoped(
				Effect.gen(function* () {
					const pull = yield* Stream.toPull(source)
					yield* pull.pipe(
						Effect.flatMap((items) => Queue.offerAll(chunks, items)),
						Effect.forever,
						Effect.catchCause((cause) => Queue.failCause(chunks, cause)),
					)
				}),
			)
			// The terminal pull reaches the consumer before the provider's scope
			// closes. Opaque provider finalizers cannot hold the SDK request scope.
			yield* Effect.acquireRelease(Effect.forkDetach(produce), (producer) =>
				Queue.shutdown(chunks).pipe(
					Effect.andThen(Effect.forkDetach(Fiber.interrupt(producer))),
					Effect.asVoid,
				),
			)
			return Stream.fromQueue(chunks)
		}),
	)

export const streamResponseBody = (
	response: HttpClientResponse.HttpClientResponse,
): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> => {
	const webResponse = HttpClientResponse.toWeb(response)
	const body = Option.isSome(webResponse) ? webResponse.value.body : null
	if (body === null) {
		return uncoupledStream(response.stream)
	}
	return Stream.fromReadableStream({
		evaluate: () => uncoupledBody(body),
		onError: (cause) =>
			new HttpClientError.HttpClientError({
				reason: new HttpClientError.DecodeError({ request: response.request, response, cause }),
			}),
	})
}

export const readBoundedResponseText = (
	response: HttpClientResponse.HttpClientResponse,
	maxBytes: number,
	timeoutMs: number,
): Effect.Effect<string> =>
	Effect.gen(function* () {
		const webResponse = HttpClientResponse.toWeb(response)
		if (Option.isSome(webResponse) && webResponse.value.bodyUsed) {
			const read = yield* Effect.timeoutOption(
				Effect.option(response.arrayBuffer),
				Duration.millis(timeoutMs),
			)
			const bytes = new Uint8Array(
				Option.getOrUndefined(Option.flatten(read)) ?? new ArrayBuffer(0),
			)
			const decoded = new TextDecoder().decode(bytes.subarray(0, maxBytes))
			return bytes.byteLength > maxBytes ? `${decoded}…` : decoded
		}
		const chunks: Array<Uint8Array> = []
		let totalBytes = 0
		let truncated = false
		const readBody = streamResponseBody(response).pipe(
			Stream.takeUntil((chunk) => {
				if (totalBytes + chunk.byteLength > maxBytes) {
					const remaining = maxBytes - totalBytes
					if (remaining > 0) {
						chunks.push(chunk.subarray(0, remaining))
						totalBytes += remaining
					}
					truncated = true
					return true
				}
				chunks.push(chunk)
				totalBytes += chunk.byteLength
				return false
			}),
			Stream.runDrain,
			Effect.ignore,
			Effect.catchDefect(() => Effect.void),
		)
		const outcome = yield* Effect.timeoutOption(readBody, Duration.millis(timeoutMs))
		const timedOut = Option.isNone(outcome)
		if (totalBytes === 0) {
			return ""
		}
		const decoded = new TextDecoder().decode(joinBytes(chunks))
		return truncated || timedOut ? `${decoded}…` : decoded
	})

const MAX_ERROR_BODY_BYTES = 16 * 1024

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

export const readHttpErrorBody = (
	response: HttpClientResponse.HttpClientResponse,
	timeoutMs: number,
): Effect.Effect<Option.Option<CheckfuSdkError>> =>
	Effect.map(readBoundedResponseText(response, MAX_ERROR_BODY_BYTES, timeoutMs), (bodyText) => {
		const parsed = Option.flatMap(decodeUnknownJson(bodyText), decodeApiErrorEnvelope)
		if (Option.isSome(parsed)) {
			return Option.some(
				fromApiErrorEnvelope(parsed.value, { status: response.status, headers: response.headers }),
			)
		}
		const detail = bodyText.trim()
		if (detail.length === 0) {
			return Option.none()
		}
		return Option.some(
			makeApiStatusError(response.status, `HTTP ${response.status}: ${errorBodyLine(detail)}`, {
				headers: response.headers,
				requestId: response.headers["request-id"] ?? response.headers["x-request-id"],
				body: detail,
			}),
		)
	})

export const decodeHttpErrorBody = (
	response: HttpClientResponse.HttpClientResponse,
	timeoutMs: number,
): Effect.Effect<CheckfuSdkError> =>
	Effect.map(readHttpErrorBody(response, timeoutMs), (decoded) =>
		Option.getOrElse(decoded, () =>
			makeApiStatusError(response.status, `HTTP ${response.status}`, {
				headers: response.headers,
				requestId: response.headers["request-id"] ?? response.headers["x-request-id"],
			}),
		),
	)

export const normalizeApiUrl = (
	raw: string,
	options?: NormalizeApiUrlOptions,
): Effect.Effect<string, CheckfuConfigError> => {
	const result = parseNormalizedApiUrl(raw, options)
	return result.ok
		? Effect.succeed(result.url)
		: Effect.fail(new CheckfuConfigError({ message: result.message }))
}

const optionalConfigString = (
	name: string,
): Effect.Effect<Option.Option<string>, CheckfuConfigError> =>
	Config.option(Config.String(name)).pipe(
		Effect.mapBoth({
			onSuccess: Option.filter((value) => value.trim().length > 0),
			onFailure: (err) =>
				new CheckfuConfigError({ message: `Failed to read ${name}: ${err.message}` }),
		}),
	)

export const resolveBaseUrl = (
	override: string | undefined,
	options?: NormalizeApiUrlOptions,
): Effect.Effect<string, CheckfuConfigError> =>
	Effect.gen(function* () {
		if (override !== undefined) {
			return yield* normalizeApiUrl(override, options)
		}
		const baseUrl = yield* optionalConfigString("CHECKFU_BASE_URL")
		return Option.isSome(baseUrl) ? yield* normalizeApiUrl(baseUrl.value, options) : DEFAULT_API_URL
	})

export const normalizeApiKey = (
	raw: string | Redacted.Redacted<string> | (() => Promise<string>),
): Effect.Effect<ApiKeySource, CheckfuConfigError> => {
	if (typeof raw === "function") {
		return Effect.succeed(raw)
	}
	const value = (typeof raw === "string" ? raw : Redacted.value(raw)).trim()
	if (value.length === 0) {
		return Effect.fail(
			new CheckfuConfigError({
				message:
					"Missing CHECKFU_API_KEY. Pass apiKey or export CHECKFU_API_KEY before calling the Checkfu API.",
			}),
		)
	}
	return Effect.succeed(Redacted.make(value))
}

export const resolveApiKey = (
	override: string | Redacted.Redacted<string> | (() => Promise<string>) | undefined,
): Effect.Effect<ApiKeySource, CheckfuConfigError> => {
	if (override !== undefined) {
		return normalizeApiKey(override)
	}
	return Config.option(Config.Redacted("CHECKFU_API_KEY")).pipe(
		Effect.mapError(
			(err) =>
				new CheckfuConfigError({ message: `Failed to read CHECKFU_API_KEY: ${err.message}` }),
		),
		Effect.flatMap((maybeKey) => {
			if (Option.isNone(maybeKey) || Redacted.value(maybeKey.value).trim().length === 0) {
				return Effect.fail(
					new CheckfuConfigError({
						message:
							"Missing CHECKFU_API_KEY environment variable. Export CHECKFU_API_KEY before calling the Checkfu API.",
					}),
				)
			}
			return Effect.succeed(Redacted.make(Redacted.value(maybeKey.value).trim()))
		}),
	)
}

const nonEmptySecret = (raw: string | Redacted.Redacted<string>) => {
	const value = (typeof raw === "string" ? raw : Redacted.value(raw)).trim()
	return value.length > 0 ? Option.some(Redacted.make(value)) : Option.none()
}

export const resolveWebhookSecret = (
	override: string | Redacted.Redacted<string> | undefined,
	current?: Option.Option<Redacted.Redacted<string>>,
): Effect.Effect<Option.Option<Redacted.Redacted<string>>, CheckfuConfigError> => {
	if (override !== undefined) {
		return Effect.succeed(nonEmptySecret(override))
	}
	if (current !== undefined) {
		return Effect.succeed(current)
	}
	return Config.option(Config.Redacted("CHECKFU_WEBHOOK_SECRET")).pipe(
		Effect.mapBoth({
			onSuccess: Option.flatMap(nonEmptySecret),
			onFailure: (err) =>
				new CheckfuConfigError({
					message: `Failed to read CHECKFU_WEBHOOK_SECRET: ${err.message}`,
				}),
		}),
	)
}

export const resolveWorkspaceId = (
	override: string | undefined,
	current?: string,
): Effect.Effect<string | undefined, CheckfuConfigError> => {
	if (override !== undefined) {
		return Effect.fromResult(normalizeWorkspaceId(override))
	}
	if (current !== undefined) {
		return Effect.succeed(current)
	}
	return Config.option(Config.String("CHECKFU_WORKSPACE")).pipe(
		Effect.mapError(
			(err) =>
				new CheckfuConfigError({
					message: `Failed to read CHECKFU_WORKSPACE: ${err.message}`,
				}),
		),
		Effect.flatMap((value) =>
			Effect.fromResult(normalizeWorkspaceId(Option.getOrUndefined(value))),
		),
	)
}

export const forbidIdempotencyKey = (
	operation: string,
	options: KeyOptions | undefined,
	inlineOptions?: KeyOptions,
): Effect.Effect<void, CheckfuConfigError> => {
	const refusal = idempotencyKeyRefusal(operation, options, inlineOptions)
	return refusal === undefined ? Effect.void : Effect.fail(refusal)
}

export const resolveLogger = (
	level: LogLevel | undefined,
	logger: Logger | undefined,
): Result.Result<Logger, CheckfuConfigError> => {
	const made = makeLogger(level, logger)
	return made instanceof CheckfuConfigError ? Result.fail(made) : Result.succeed(made)
}

export const normalizeWorkspaceId = (
	workspace: string | undefined,
): Result.Result<string | undefined, CheckfuConfigError> => {
	const checked = checkWorkspaceId(workspace)
	return checked instanceof CheckfuConfigError
		? Result.fail(checked)
		: Result.succeed(checked.value)
}

export const resolveDefaultHeaders = (
	headers: HeadersLike | undefined,
): Result.Result<HeaderMap | undefined, CheckfuConfigError> => {
	const checked = checkDefaultHeaders(headers)
	return checked instanceof CheckfuConfigError
		? Result.fail(checked)
		: Result.succeed(checked.value)
}

export const applyHeaders = (
	request: HttpClientRequest.HttpClientRequest,
	headers: HeadersLike | undefined,
): HttpClientRequest.HttpClientRequest => {
	const map = toHeaderMap(headers)
	if (map === undefined) {
		return request
	}
	let next = request
	for (const [key, value] of Object.entries(map)) {
		if (value === undefined) {
			continue
		}
		if (value === null) {
			next = HttpClientRequest.removeHeader(next, key)
		} else {
			next = HttpClientRequest.setHeader(next, key, value)
		}
	}
	return next
}

/** A fixed API key, or a function the client calls before every request so the key can rotate. */
export type ApiKeySource = Redacted.Redacted<string> | (() => Promise<string>)

const resolveBearer = (
	apiKey: ApiKeySource,
	request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<string, HttpClientError.HttpClientError> => {
	if (typeof apiKey !== "function") {
		return Effect.succeed(Redacted.value(apiKey))
	}
	const missingKey = (cause: unknown) =>
		new HttpClientError.HttpClientError({
			reason: new HttpClientError.TransportError({
				request,
				cause,
				description: "The apiKey function did not provide an API key",
			}),
		})
	return Effect.tryPromise({ try: apiKey, catch: missingKey }).pipe(
		Effect.flatMap((key) => {
			const trimmed = typeof key === "string" ? key.trim() : ""
			return trimmed.length > 0
				? Effect.succeed(trimmed)
				: Effect.fail(missingKey(keyFunctionAnswerError(key)))
		}),
	)
}

export interface MakeAuthorizedHttpClientOptions {
	readonly defaultHeaders?: HeadersLike | undefined
	readonly existingRequestInit?: globalThis.RequestInit | undefined
	readonly logger?: Logger | undefined
	readonly redirectErrorMessage?: ((status: number) => string) | undefined
}

export const makeAuthorizedHttpClient = (
	rawHttpClient: HttpClient.HttpClient,
	apiKey: ApiKeySource,
	options?: MakeAuthorizedHttpClientOptions,
): HttpClient.HttpClient => {
	const defaultHeaders = options?.defaultHeaders
	const existingRequestInit = options?.existingRequestInit
	const logger = options?.logger
	const formatRedirect =
		options?.redirectErrorMessage ??
		((status: number) =>
			`Unexpected HTTP ${status} redirect (redirects are not followed). Check baseURL.`)

	const scopedClient = HttpClient.withScope(rawHttpClient)
	return rawHttpClient.pipe(
		HttpClient.transform((effect, request) =>
			Effect.gen(function* () {
				const meta = yield* CurrentRequestTransportMeta
				const execute =
					meta?.scope === undefined
						? effect
						: Effect.provideService(
								scopedClient.postprocess(Effect.succeed(request)),
								Scope.Scope,
								meta.scope,
							)
				logger?.debug(`checkfu: ${request.method} ${request.url}`)
				meta?.onRequest?.(request.method)
				const response = yield* Effect.provideService(execute, FetchHttpClient.RequestInit, {
					...existingRequestInit,
					redirect: "manual",
				})
				logger?.debug(
					`checkfu: ${request.method} ${request.url} -> ${response.status}`,
					response.headers["request-id"] ?? response.headers["x-request-id"] ?? "",
				)
				meta?.onResponse?.(response)
				if (isRedirectStatus(response.status)) {
					yield* cancelResponseBody(response)
					return yield* new HttpClientError.HttpClientError({
						reason: new HttpClientError.StatusCodeError({
							request: response.request,
							response,
							description: formatRedirect(response.status),
						}),
					})
				}
				return response
			}),
		),
		HttpClient.mapRequestEffect((request) =>
			Effect.gen(function* () {
				const meta = yield* CurrentRequestTransportMeta
				const bearer = yield* resolveBearer(apiKey, request)
				let next = HttpClientRequest.bearerToken(request, bearer)
				next = applyHeaders(next, defaultHeaders)
				next = applyHeaders(next, meta?.headers)
				const refused = makeHeaders(next.headers)
				return refused instanceof CheckfuConfigError
					? yield* new HttpClientError.HttpClientError({
							reason: new HttpClientError.TransportError({
								request,
								cause: refused,
								description: refused.message,
							}),
						})
					: next
			}),
		),
	)
}

export const generateIdempotencyKey = (
	random: SecureRandom.SecureRandom["Service"],
	prefix = "sdk",
): Effect.Effect<string> =>
	Effect.map(random.randomBytes(12), (bytes) => `${prefix}_${Hex.encode(bytes)}`)
