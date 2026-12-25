import { requestSchemaMessage } from "./RequestFields.ts"
import * as Clock from "effect/Clock"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { CheckfuApi } from "./Api.ts"
import type { CheckfuHttpApiClient, ClientEventId } from "./Api.ts"
import {
	asEndpointSseEvent,
	asEndpointSseStream,
	dropUndefinedKeys,
	endpointParamsCodec,
	lookupRawSseMethod,
	prepareSecretInput,
} from "./Boundary.ts"
import type {
	ApiEndpoint,
	ApiEndpointName,
	ApiGroupName,
	EndpointDecodedParams,
	EndpointProp,
	EndpointSseEvent,
	EndpointSuccess,
	IsoDateTimes,
	RelaxOptionalBody,
	RelaxOptionalProps,
	SchemaTypeOrNever,
	WireInput,
} from "./Boundary.ts"
import {
	APIConnectionError,
	APIConnectionTimeoutError,
	BadRequestError,
	CheckfuConfigError,
	makeApiStatusError,
	PaginationCursorCycleError,
	isAPIStatusError,
	mapRawClientError,
} from "./Errors.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import { idempotencyHeaderError } from "./IdempotencyKey.ts"
import { snapshotSessionStreamOptions, streamApiSse, streamSessionEvents } from "./Sse.ts"
import type { StreamSessionEventsOptions } from "./Sse.ts"
import {
	CurrentRequestTransportMeta,
	forbidIdempotencyKey,
	snapshotHeaders,
	computeRetryDelayMs,
	lookupHeader,
	mergeHeaderMaps,
	parseRetryAfterMs,
	readHttpErrorBody,
	shouldRetryError,
	validatePathSegment,
} from "./Transport.ts"
import type { HeaderMap, HeadersLike, Logger, ReplayRequest, RetrySafety } from "./Transport.ts"
import { afterUncertainAttempt, attemptMayBeDone, timeoutMessage } from "./TransportCore.ts"

export { dropUndefinedKeys, forbidIdempotencyKey }

export type {
	ApiEndpoint,
	ApiEndpointName,
	ApiGroupName,
	EndpointDecodedParams,
	EndpointSseEvent,
	EndpointSuccess,
	IsoDateTimes,
	RelaxOptionalProps,
}

type JsonPayloadOf<P> =
	P extends ReadonlyMap<string, { readonly schemas: ReadonlyArray<Schema.Top> }>
		? never
		: P extends Schema.Top
			? P["Type"]
			: never

type JsonPayloadEncodedOf<P> =
	P extends ReadonlyMap<string, { readonly schemas: ReadonlyArray<Schema.Top> }>
		? never
		: P extends Schema.Top
			? P["Encoded"]
			: never

export type PathParam<
	G extends ApiGroupName,
	E extends ApiEndpointName<G>,
	K extends keyof EndpointDecodedParams<G, E>,
> = EndpointDecodedParams<G, E>[K] extends number ? number : string

export type EndpointParams<G extends ApiGroupName, E extends ApiEndpointName<G>> = IsoDateTimes<
	EndpointDecodedParams<G, E>
>

export type EndpointQuery<G extends ApiGroupName, E extends ApiEndpointName<G>> = SchemaTypeOrNever<
	EndpointProp<ApiEndpoint<G, E>, "~Query">
>

export type EndpointBody<G extends ApiGroupName, E extends ApiEndpointName<G>> = JsonPayloadOf<
	EndpointProp<ApiEndpoint<G, E>, "~Payload">
>

export type RequestBody<G extends ApiGroupName, E extends ApiEndpointName<G>> = RelaxOptionalBody<
	EndpointBody<G, E>
>

export type EndpointJsonBody<
	G extends ApiGroupName,
	E extends ApiEndpointName<G>,
> = JsonPayloadEncodedOf<EndpointProp<ApiEndpoint<G, E>, "~Payload">>

/** The body a Promise method takes: the JSON the API reads. */
export type PromiseBody<G extends ApiGroupName, E extends ApiEndpointName<G>> = WireInput<
	EndpointBody<G, E>
>

/** The query a Promise method takes, with timestamps as ISO 8601 strings. */
export type PromiseQuery<G extends ApiGroupName, E extends ApiEndpointName<G>> = IsoDateTimes<
	RelaxOptionalProps<EndpointQuery<G, E>>
>

export type EndpointJsonSuccess<
	G extends ApiGroupName,
	E extends ApiEndpointName<G>,
> = IsoDateTimes<EndpointSuccess<G, E>>

import type { ItemOf, WithRequestId } from "./PromiseRuntime.ts"
export type { ItemOf, WithRequestId }

export type EndpointJsonResult<
	G extends ApiGroupName,
	E extends ApiEndpointName<G>,
> = WithRequestId<EndpointJsonSuccess<G, E>>

type CheckfuApiGroup = (typeof CheckfuApi.groups)[ApiGroupName]
type CheckfuEndpointValues<G> = G extends { readonly endpoints: infer E } ? E[keyof E] : never
type AnyCheckfuEndpoint = CheckfuEndpointValues<CheckfuApiGroup>

const lookupCheckfuEndpoint = (
	groupName: string,
	endpointName: string,
): AnyCheckfuEndpoint | undefined => {
	for (const [name, group] of Object.entries(CheckfuApi.groups)) {
		if (name !== groupName) {
			continue
		}
		const endpoints: Readonly<Record<string, AnyCheckfuEndpoint>> = group.endpoints
		return endpoints[endpointName]
	}
	return undefined
}

export interface OperationShape<
	Path = never,
	Query = never,
	Body = never,
	Result = unknown,
	JsonResult = IsoDateTimes<Result>,
	JsonBody = Body,
> {
	readonly path: Path
	readonly query: Query
	readonly body: Body
	readonly result: Result
	readonly jsonResult: JsonResult
	readonly jsonBody: JsonBody
}

export type PathOf<O extends OperationShape<unknown, unknown, unknown, unknown, unknown>> =
	O["path"]
export type QueryOf<O extends OperationShape<unknown, unknown, unknown, unknown, unknown>> =
	O["query"]
export type BodyOf<O extends OperationShape<unknown, unknown, unknown, unknown, unknown>> =
	O["body"]
export type JsonBodyOf<
	O extends OperationShape<unknown, unknown, unknown, unknown, unknown, unknown>,
> = O["jsonBody"]
export type ResultOf<O extends OperationShape<unknown, unknown, unknown, unknown, unknown>> =
	O["result"]
export type JsonResultOf<O extends OperationShape<unknown, unknown, unknown, unknown, unknown>> =
	O["jsonResult"]

export interface PageEnvelope<Item> {
	readonly data: ReadonlyArray<Item>
	readonly next_page: string | null
	readonly prev_page?: string | null
}

export interface RequestOptions<Key extends string = string> {
	readonly headers?: HeadersLike | undefined
	readonly timeout?: Duration.Input | null | undefined
	readonly maxRetries?: number | undefined
	readonly idempotencyKey?: Key | undefined
	readonly withResponse?: false | undefined
}

export interface WithResponseRequestOptions<Key extends string = string> {
	readonly headers?: HeadersLike | undefined
	readonly timeout?: Duration.Input | null | undefined
	readonly maxRetries?: number | undefined
	readonly idempotencyKey?: Key | undefined
	readonly withResponse: true
}

export type AnyRequestOptions<Key extends string = string> =
	| RequestOptions<Key>
	| WithResponseRequestOptions<Key>

const snapshotDuration = Option.liftThrowable((input: Duration.Input) => {
	const duration = Duration.fromInputUnsafe(input)
	if (duration !== input) {
		return duration
	}
	return Duration.match(duration, {
		onMillis: (millis) => millis,
		onNanos: (nanos) => nanos,
		onInfinity: () => Infinity,
		onNegativeInfinity: () => -Infinity,
	})
})

// Retain parse failures so runtime validation can report the typed error at dispatch.
const invalidTimeoutSnapshot: Duration.DurationObject = Object.freeze({})

const snapshotTimeout = (timeout: Duration.Input | null | undefined) =>
	timeout !== invalidTimeoutSnapshot && timeout !== null && typeof timeout === "object"
		? Option.getOrElse(snapshotDuration(timeout), () => invalidTimeoutSnapshot)
		: timeout

export const snapshotRequestOptions = <Options extends AnyRequestOptions>(
	options: Options | undefined,
): Options | undefined =>
	options === undefined
		? undefined
		: {
				...options,
				headers: snapshotHeaders(options.headers),
				idempotencyKey: options.idempotencyKey,
				maxRetries: options.maxRetries,
				timeout: snapshotTimeout(options.timeout),
				withResponse: options.withResponse,
			}

export interface WithResponse<A> {
	readonly data: A
	readonly response: HttpClientResponse.HttpClientResponse
	readonly status: number
	readonly headers: Readonly<Record<string, string>>
	readonly requestId: string | undefined
}

export type SessionEventsStreamOptions = StreamSessionEventsOptions
export type { StreamSessionEventsParams } from "./Sse.ts"

export interface EffectSdkRuntime {
	readonly baseUrl: string
	readonly raw: CheckfuHttpApiClient
	readonly httpClient: HttpClient.HttpClient
	readonly defaultHeaders: HeaderMap | undefined
	readonly maxRetries: number
	readonly timeout: Duration.Duration | null
	readonly autoIdempotencyKey: boolean
	readonly logger: Logger
	readonly random: SecureRandom.SecureRandom["Service"]
	readonly generateIdempotencyKey: Effect.Effect<string>
}

export const normalizeMaxRetries = (
	value: number | undefined,
	fallback: number,
): Effect.Effect<number, CheckfuConfigError> => {
	const resolved = value ?? fallback
	if (!Number.isInteger(resolved) || resolved < 0) {
		return Effect.fail(
			new CheckfuConfigError({
				message: `Invalid maxRetries (${String(resolved)}). Expected a non-negative integer.`,
			}),
		)
	}
	return Effect.succeed(resolved)
}

export const resolveTimeout = (
	override: Duration.Input | null | undefined,
	defaultTimeout: Duration.Duration | null,
): Effect.Effect<Duration.Duration | null, CheckfuConfigError> => {
	if (override === undefined) {
		return Effect.succeed(defaultTimeout)
	}
	if (override === null) {
		return Effect.succeed(null)
	}
	const parsed = override === invalidTimeoutSnapshot ? Option.none() : Duration.fromInput(override)
	if (Option.isNone(parsed)) {
		return Effect.fail(new CheckfuConfigError({ message: "Invalid timeout duration." }))
	}
	if (!Duration.isFinite(parsed.value)) {
		return Effect.succeed(null)
	}
	if (Duration.toMillis(parsed.value) <= 0) {
		return Effect.fail(
			new CheckfuConfigError({ message: "Timeout must be a positive duration or null." }),
		)
	}
	return Effect.succeed(parsed.value)
}

const invalidPath = (message: string) =>
	new BadRequestError({ status: 400, errorType: "invalid_request_error", message })

export const decodeEndpointParams = <G extends ApiGroupName, E extends ApiEndpointName<G>>(
	group: G,
	endpoint: E,
	pathArgs: Readonly<Record<string, string | number>>,
): Effect.Effect<EndpointDecodedParams<G, E>, BadRequestError> => {
	for (const [label, value] of Object.entries(pathArgs)) {
		const pathErr = typeof value === "string" ? validatePathSegment(value, label) : undefined
		if (pathErr !== undefined) {
			return Effect.fail(invalidPath(pathErr))
		}
	}
	const endpointDef = lookupCheckfuEndpoint(String(group), String(endpoint))
	const paramsSchema = endpointDef?.params
	if (paramsSchema === undefined) {
		return Effect.fail(
			invalidPath(`Endpoint ${String(group)}.${String(endpoint)} does not accept path parameters.`),
		)
	}
	const params = endpointParamsCodec<G, E>(paramsSchema)
	return Schema.encodeUnknownEffect(params)(pathArgs).pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(params)),
		Effect.mapError((err) => invalidPath(`Invalid path parameters: ${err.message}`)),
	)
}

const validateClientIdempotencyKey = (
	key: string,
): Effect.Effect<ClientEventId, BadRequestError> => {
	const error = idempotencyHeaderError(key)
	if (error === undefined) {
		return Effect.succeed(key)
	}
	return Effect.fail(
		new BadRequestError({
			status: 400,
			errorType: "invalid_request_error",
			message: `Invalid idempotencyKey: ${error}.`,
		}),
	)
}

export const resolveCallIdempotencyKey = (
	runtime: EffectSdkRuntime,
	options: AnyRequestOptions | undefined,
): Effect.Effect<ClientEventId | undefined, BadRequestError> => {
	const perCallHeader = lookupHeader(options?.headers, "idempotency-key")
	if (perCallHeader !== undefined) {
		return perCallHeader === null ? Effect.undefined : validateClientIdempotencyKey(perCallHeader)
	}
	if (options?.idempotencyKey !== undefined) {
		return validateClientIdempotencyKey(options.idempotencyKey)
	}
	if (
		!runtime.autoIdempotencyKey ||
		lookupHeader(runtime.defaultHeaders, "idempotency-key") === null
	) {
		return Effect.undefined
	}
	return Effect.flatMap(runtime.generateIdempotencyKey, validateClientIdempotencyKey)
}

export const resolveRequiredIdempotencyKey = (
	runtime: EffectSdkRuntime,
	options: AnyRequestOptions | undefined,
): Effect.Effect<ClientEventId, BadRequestError> =>
	Effect.filterOrFail(
		resolveCallIdempotencyKey({ ...runtime, autoIdempotencyKey: false }, options),
		(key): key is ClientEventId => key !== undefined,
		() =>
			new BadRequestError({
				status: 400,
				errorType: "invalid_request_error",
				message:
					"This operation needs an idempotencyKey you keep: resending the request with the same key returns what the first request created.",
			}),
	)

export const withResolvedIdempotencyKey = (
	options: AnyRequestOptions | undefined,
	key: ClientEventId | undefined,
): AnyRequestOptions => {
	const headers = mergeHeaderMaps(options?.headers, {
		"idempotency-key": key ?? null,
	})
	return options === undefined ? { headers } : { ...options, headers }
}

const ERROR_BODY_TIMEOUT_MS = 2000

export const requestPayload = <G extends ApiGroupName, E extends ApiEndpointName<G>>(
	group: G,
	endpoint: E,
	body: RequestBody<G, E>,
): EndpointBody<G, E> => {
	const payload = dropUndefinedKeys<EndpointBody<G, E>>(body)
	const schemas = lookupCheckfuEndpoint(String(group), String(endpoint))?.payload.get(
		"application/json",
	)?.schemas
	return schemas?.length === 1 ? prepareSecretInput(schemas[0].ast, payload) : payload
}

const unreadErrorResponse = (error: unknown): HttpClientResponse.HttpClientResponse | undefined => {
	if (!HttpClientError.isHttpClientError(error)) {
		return undefined
	}
	const { reason } = error
	if (reason._tag === "DecodeError") {
		const { status } = reason.response
		return status < 200 || status >= 300 ? reason.response : undefined
	}
	if (reason._tag === "StatusCodeError") {
		const { status } = reason.response
		return status >= 400 || status < 200 ? reason.response : undefined
	}
	return undefined
}

export const executeWithRetries = <A, E, ReplayError = never>(
	runtime: EffectSdkRuntime,
	spanName: string,
	safety: RetrySafety,
	options: AnyRequestOptions | undefined,
	invoke: () => Effect.Effect<readonly [A, HttpClientResponse.HttpClientResponse], E>,
	decodeReplay?: (
		response: HttpClientResponse.HttpClientResponse,
	) => Effect.Effect<NoInfer<A>, ReplayError>,
): Effect.Effect<WithResponse<A>, CheckfuSdkError> =>
	Effect.gen(function* () {
		const maxRetries = yield* normalizeMaxRetries(options?.maxRetries, runtime.maxRetries)
		const effectiveTimeout = yield* resolveTimeout(options?.timeout, runtime.timeout)
		let replay: ReplayRequest | undefined
		// The caller can repeat a write with its own key. It never sees a generated one.
		const callerKeyed = options?.idempotencyKey !== undefined
		let sentMethod: string | undefined

		const runAttempt = (): Effect.Effect<WithResponse<A>, CheckfuSdkError> =>
			Effect.suspend(() => {
				let lastResponse: HttpClientResponse.HttpClientResponse | undefined
				const meta = {
					headers: options?.headers,
					...(decodeReplay === undefined || maxRetries === 0
						? {}
						: {
								onReplay: (transport: ReplayRequest) => {
									replay ??= transport
								},
							}),
					onRequest: (method: string) => {
						sentMethod = callerKeyed ? undefined : method
					},
					onResponse: (res: HttpClientResponse.HttpClientResponse) => {
						lastResponse = res
					},
				}
				const dispatched: Effect.Effect<
					readonly [A, HttpClientResponse.HttpClientResponse],
					E | ReplayError | HttpClientError.HttpClientError
				> =
					replay === undefined || decodeReplay === undefined
						? invoke()
						: Effect.flatMap(Effect.suspend(replay), (response) =>
								Effect.map(decodeReplay(response), (value) => [value, response] as const),
							)
				const attempt = Effect.provideService(dispatched, CurrentRequestTransportMeta, meta).pipe(
					Effect.map(([data, response]): WithResponse<A> => ({
						data,
						response,
						status: response.status,
						headers: response.headers,
						requestId: response.headers["request-id"],
					})),
					Effect.catch((error) => {
						if (Schema.isSchemaError(error) && lastResponse === undefined) {
							return Effect.fail(
								new BadRequestError({
									status: 400,
									errorType: "invalid_request_error",
									message: `Invalid request parameters (checked before sending): ${requestSchemaMessage(error)}`,
								}),
							)
						}
						const mapped = mapRawClientError(error, lastResponse?.headers, callerKeyed)
						const response = unreadErrorResponse(error)
						if (response === undefined) {
							return Effect.fail(mapped)
						}
						return Effect.flatMap(readHttpErrorBody(response, ERROR_BODY_TIMEOUT_MS), (decoded) =>
							Effect.fail(Option.getOrElse(decoded, () => mapped)),
						)
					}),
				)
				if (effectiveTimeout === null) {
					return attempt
				}
				return attempt.pipe(
					Effect.timeoutOrElse({
						duration: effectiveTimeout,
						orElse: (): Effect.Effect<never, CheckfuSdkError> => {
							const received = lastResponse
							if (received !== undefined && (received.status < 200 || received.status >= 300)) {
								return Effect.fail(
									makeApiStatusError(received.status, `HTTP ${received.status}`, {
										headers: received.headers,
										requestId: received.headers["request-id"] ?? received.headers["x-request-id"],
									}),
								)
							}
							return Effect.fail(
								new APIConnectionTimeoutError({
									message: timeoutMessage(Duration.format(effectiveTimeout), sentMethod),
								}),
							)
						},
					}),
				)
			})

		let attemptNumber = 0
		let mayBeDone = false
		for (;;) {
			const outcome = yield* Effect.result(runAttempt())
			if (outcome._tag === "Success") {
				return outcome.success
			}
			const err = outcome.failure
			if (attemptNumber >= maxRetries || !shouldRetryError(err, safety)) {
				return yield* Effect.fail(mayBeDone ? afterUncertainAttempt(err) : err)
			}
			mayBeDone ||= attemptMayBeDone(err, sentMethod)
			const nowMillis = yield* Clock.currentTimeMillis
			const retryAfterMs =
				isAPIStatusError(err) && err.headers !== undefined
					? parseRetryAfterMs(Object.fromEntries(err.headers), nowMillis)
					: undefined
			const jitterInt = yield* runtime.random.intBetween(0, 1000)
			const delayMs = computeRetryDelayMs(attemptNumber, retryAfterMs, jitterInt / 1000)
			attemptNumber += 1
			runtime.logger.info(
				`checkfu: retrying ${spanName} in ${delayMs}ms (retry ${attemptNumber} of ${maxRetries}) after ${err._tag}`,
			)
			if (delayMs > 0) {
				yield* Effect.sleep(Duration.millis(delayMs))
			}
		}
	}).pipe(Effect.withSpan(spanName))

export function unwrapResponse<A>(
	effect: Effect.Effect<WithResponse<A>, CheckfuSdkError>,
	options: WithResponseRequestOptions,
): Effect.Effect<WithResponse<A>, CheckfuSdkError>
export function unwrapResponse<A>(
	effect: Effect.Effect<WithResponse<A>, CheckfuSdkError>,
	options?: RequestOptions,
): Effect.Effect<A, CheckfuSdkError>
export function unwrapResponse<A>(
	effect: Effect.Effect<WithResponse<A>, CheckfuSdkError>,
	options?: AnyRequestOptions,
): Effect.Effect<A | WithResponse<A>, CheckfuSdkError>
export function unwrapResponse<A>(
	effect: Effect.Effect<WithResponse<A>, CheckfuSdkError>,
	options?: AnyRequestOptions,
): Effect.Effect<A | WithResponse<A>, CheckfuSdkError> {
	return options?.withResponse === true ? effect : Effect.map(effect, (res) => res.data)
}

export const executePaginatedPagesEffect = <Page extends PageEnvelope<unknown>>(
	fetchPage: (page: string | undefined) => Effect.Effect<Page, CheckfuSdkError>,
	initialPage: string | undefined,
): Stream.Stream<Page, CheckfuSdkError> =>
	Stream.suspend(() => {
		const seen = new Set<string>(initialPage === undefined ? [] : [initialPage])
		return Stream.unfold<
			string | null | undefined | PaginationCursorCycleError,
			Page,
			CheckfuSdkError,
			never
		>(initialPage, (token) => {
			if (token === null) {
				return Effect.undefined
			}
			if (token instanceof PaginationCursorCycleError) {
				return Effect.fail(token)
			}
			return fetchPage(token).pipe(
				Effect.map((page) => {
					const next = page.next_page
					if (next !== null && seen.has(next)) {
						return [
							page,
							new PaginationCursorCycleError({
								message: `Pagination cursor did not advance (${token} -> ${next}).`,
							}),
						] as const
					}
					if (next !== null) {
						seen.add(next)
					}
					return [page, next] as const
				}),
			)
		})
	})

export const executePaginatedStreamEffect = <Item>(
	fetchPage: (page: string | undefined) => Effect.Effect<PageEnvelope<Item>, CheckfuSdkError>,
	initialPage: string | undefined,
): Stream.Stream<Item, CheckfuSdkError> =>
	executePaginatedPagesEffect(fetchPage, initialPage).pipe(
		Stream.flatMap((page) => Stream.fromIterable(page.data)),
	)

const decodeGenericSseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))

export const executeEndpointSseEffect = <G extends ApiGroupName, E extends ApiEndpointName<G>>(
	runtime: EffectSdkRuntime,
	group: G,
	endpoint: E,
	rawParams: Readonly<Record<string, string>>,
	rawQuery:
		| Readonly<Record<string, string | number | boolean | ReadonlyArray<string> | undefined>>
		| undefined,
	options?: StreamSessionEventsOptions,
): Stream.Stream<EndpointSseEvent<G, E>, CheckfuSdkError> => {
	if (group === "sessions" && endpoint === "streamEvents") {
		return asEndpointSseStream<G, E>(
			streamSessionEvents(
				runtime.raw,
				rawParams["session_id"] ?? "",
				rawQuery,
				options,
				runtime.defaultHeaders,
			),
		)
	}
	const requestOptions = snapshotSessionStreamOptions(options)
	return Stream.unwrap(
		Effect.gen(function* () {
			yield* forbidIdempotencyKey(`${String(group)}.${String(endpoint)}`, requestOptions)
			const hasParams = Object.keys(rawParams).length > 0
			const decodedParams = hasParams
				? yield* decodeEndpointParams(group, endpoint, rawParams)
				: undefined
			const method = lookupRawSseMethod(runtime.raw, String(group), String(endpoint))
			if (method === undefined) {
				return yield* Effect.fail(
					new BadRequestError({
						status: 400,
						errorType: "invalid_request_error",
						message: `Unknown endpoint ${String(group)}.${String(endpoint)}.`,
					}),
				)
			}
			return streamApiSse<EndpointSseEvent<G, E>>({
				open: () =>
					method({
						...(decodedParams === undefined ? {} : { params: decodedParams }),
						...(rawQuery === undefined ? {} : { query: rawQuery }),
						responseMode: "response-only",
					}),
				decodeEvent: (rawData) =>
					decodeGenericSseJson(rawData).pipe(
						Effect.mapBoth({
							onSuccess: (parsed) => asEndpointSseEvent<G, E>(parsed),
							onFailure: (err) =>
								new APIConnectionError({
									message: `Invalid SSE event payload: ${err.message}`,
									cause: err,
									transient: false,
								}),
						}),
					),
				defaultHeaders: runtime.defaultHeaders,
				options: requestOptions,
			})
		}),
	)
}

export type RequestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"

export type RequestQuery = Readonly<
	Record<string, string | number | boolean | ReadonlyArray<string | number | boolean> | undefined>
>

/** An API call the resource methods do not cover yet. `path` is relative to the base URL, such as `/v1/agents`. */
export interface APIRequest {
	readonly method: RequestMethod
	readonly path: string
	readonly query?: RequestQuery | undefined
	readonly body?: unknown
}

const decodeRequestResult = (
	response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<unknown, HttpClientError.HttpClientError> => {
	if (response.status === 204 || response.status === 205) {
		return Effect.undefined
	}
	const contentType = (response.headers["content-type"] ?? "").toLowerCase()
	return contentType.includes("json")
		? response.json
		: Effect.map(response.text, (text) => (text.length === 0 ? undefined : text))
}

export const executeRequestEffect = (
	runtime: EffectSdkRuntime,
	request: APIRequest,
	options?: AnyRequestOptions,
): Effect.Effect<WithResponse<unknown>, CheckfuSdkError> =>
	Effect.suspend(() => {
		if (!request.path.startsWith("/") || request.path.startsWith("//")) {
			return Effect.fail(
				new BadRequestError({
					status: 400,
					errorType: "invalid_request_error",
					message: `Request paths start with one slash, such as /v1/agents; got ${JSON.stringify(request.path)}.`,
				}),
			)
		}
		const base = HttpClientRequest.make(request.method)(runtime.baseUrl + request.path, {
			...(request.query === undefined ? {} : { urlParams: request.query }),
			acceptJson: true,
		})
		const httpRequest =
			request.body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, request.body)
		const safety: RetrySafety =
			request.method === "POST" || request.method === "PATCH"
				? options?.idempotencyKey === undefined
					? "pre-commit-only"
					: "idempotent"
				: "idempotent"
		const keyed: Effect.Effect<AnyRequestOptions | undefined, BadRequestError> =
			options?.idempotencyKey === undefined
				? Effect.succeed(options)
				: Effect.map(validateClientIdempotencyKey(options.idempotencyKey), (key) =>
						withResolvedIdempotencyKey(options, key),
					)
		return Effect.flatMap(keyed, (resolved) =>
			executeWithRetries(runtime, `${request.method} ${request.path}`, safety, resolved, () =>
				runtime.httpClient.execute(httpRequest).pipe(
					Effect.flatMap(HttpClientResponse.filterStatusOk),
					Effect.flatMap((response) =>
						Effect.map(decodeRequestResult(response), (data) => [data, response] as const),
					),
				),
			),
		)
	})
