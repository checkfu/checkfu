import * as Channel from "effect/Channel"
import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Sse from "effect/encoding/Sse"
import * as HttpClientError from "effect/http/HttpClientError"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
	CursorFromString,
	SessionEventOrLater,
	SessionEventPreview,
	statusOfErrorType,
} from "./Api.ts"
import type {
	ApiError,
	CheckfuHttpApiClient,
	SessionEvent,
	SessionPreviewType,
	SessionStreamEvent,
	UnknownSessionEvent,
} from "./Api.ts"
import {
	APIConnectionError,
	APIConnectionTimeoutError,
	isApiErrorEnvelope,
	isTransientHttpStatus,
	isLostConnection,
	mapRawClientError,
} from "./Errors.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import { SessionId } from "./Schemas.ts"
import {
	CurrentRequestTransportMeta,
	cancelResponseBody,
	decodeHttpErrorBody,
	forbidIdempotencyKey,
	snapshotHeaders,
	lookupHeader,
	mergeHeaderMaps,
	parseRetryAfterMs,
	streamResponseBody,
} from "./Transport.ts"
import type { HeaderMap, HeadersLike } from "./Transport.ts"
import { invalidRequest } from "./TransportCore.ts"
import {
	DEFAULT_SSE_ERROR_BODY_TIMEOUT_MS,
	DEFAULT_SSE_HEALTHY_IDLE_DURATION_MS,
	DEFAULT_SSE_IDLE_TIMEOUT_MS,
	DEFAULT_SSE_OPEN_TIMEOUT_MS,
	DEFAULT_SSE_RECONNECT_DELAY_MS,
	encodeEventId,
	makeSseFrameHealthTracker,
	maxSseReconnects,
	noProgressBackoffMs,
	retryDisconnectDelayMs,
	serverRetryDelayMs,
} from "./SseReconnect.ts"
import { SseFollow } from "./SseFollow.ts"
import { gaveUp } from "./SseGiveUp.ts"

export type ApiSseError =
	| ApiError
	| HttpClientError.HttpClientError
	| Schema.SchemaError
	| Sse.SseError
	| Sse.Retry
	| CheckfuSdkError

export interface StreamSseOptions {
	readonly maxReconnectAttempts?: number | undefined
	readonly baseReconnectDelayMs?: number | undefined
	readonly errorBodyTimeoutMs?: number | undefined
	readonly healthyIdleDurationMs?: number | undefined
	readonly openTimeoutMs?: number | undefined
	readonly idleTimeoutMs?: number | undefined
	readonly headers?: HeadersLike | undefined
	readonly onOpen?:
		| ((status: 200 | 204, response: HttpClientResponse.HttpClientResponse) => Effect.Effect<void>)
		| undefined
}

export type StreamSessionEventsParams = {
	readonly after?: number | undefined
	readonly event_deltas?: ReadonlyArray<SessionPreviewType> | undefined
	/** `thinking` returns the text of finished `agent.thinking` events. */
	readonly include?: "thinking" | undefined
}

export interface StreamSessionEventsOptions extends StreamSseOptions {
	readonly idempotencyKey?: undefined
}

export type { UnknownSessionEvent }

export const snapshotSessionStreamOptions = (
	options: StreamSessionEventsOptions | undefined,
): StreamSessionEventsOptions | undefined =>
	options === undefined
		? undefined
		: {
				idempotencyKey: options.idempotencyKey,
				maxReconnectAttempts: options.maxReconnectAttempts,
				baseReconnectDelayMs: options.baseReconnectDelayMs,
				errorBodyTimeoutMs: options.errorBodyTimeoutMs,
				healthyIdleDurationMs: options.healthyIdleDurationMs,
				openTimeoutMs: options.openTimeoutMs,
				idleTimeoutMs: options.idleTimeoutMs,
				headers: snapshotHeaders(options.headers),
				onOpen: options.onOpen,
			}

export interface ApiSseStreamConfig<Event, E extends ApiSseError = ApiSseError> {
	readonly open: (context: {
		readonly reconnect: boolean
		readonly cursor: string | undefined
	}) => Effect.Effect<HttpClientResponse.HttpClientResponse, E>
	readonly decodeEvent: (rawData: string) => Effect.Effect<Event, CheckfuSdkError>
	/** Logical cursor passed to open. Caller-supplied wire values belong in headers. */
	readonly initialCursor?: string | undefined
	readonly getCursor?: ((event: Event) => string | undefined) | undefined
	readonly isCursorAdvance?: ((prev: string | undefined, next: string) => boolean) | undefined
	readonly isTerminal?: ((event: Event) => boolean) | undefined
	readonly defaultHeaders?: HeaderMap | undefined
	readonly options?: StreamSseOptions | undefined
}

class IncompleteSseFrameError extends Data.TaggedError("IncompleteSseFrameError")<
	Record<never, never>
> {}

class SseTimeoutError extends Data.TaggedError("SseTimeoutError")<{
	readonly phase: "open" | "idle"
	readonly timeoutMs: number
}> {}

type SseConnectionError = ApiSseError | IncompleteSseFrameError | SseTimeoutError

const decodeCursorOption = Schema.decodeUnknownOption(CursorFromString)
const decodeSessionEvent = Schema.decodeUnknownEffect(Schema.toCodecJson(SessionEventOrLater))
const decodePreview = Schema.decodeUnknownEffect(Schema.toCodecJson(SessionEventPreview))
const decodeRawEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))

const decodeSessionStreamEvent = (raw: string) =>
	Effect.flatMap(
		decodeRawEvent(raw),
		(event): Effect.Effect<SessionStreamEvent | UnknownSessionEvent, Schema.SchemaError> =>
			event["type"] === "event_start" || event["type"] === "event_delta"
				? decodePreview(event)
				: decodeSessionEvent(event),
	)

const mapSseError = (
	error: SseConnectionError,
	headers?: Readonly<Record<string, string>>,
): CheckfuSdkError => {
	if (Predicate.isTagged(error, "SseTimeoutError")) {
		return new APIConnectionTimeoutError({
			message:
				error.phase === "open"
					? `The event stream did not open within ${error.timeoutMs} ms.`
					: `The event stream received no data for ${error.timeoutMs} ms.`,
		})
	}
	if (Predicate.isTagged(error, "IncompleteSseFrameError")) {
		return new APIConnectionError({
			message: "SSE stream closed with an incomplete SSE frame.",
		})
	}
	if (Schema.isSchemaError(error)) {
		return new APIConnectionError({
			message: `Invalid SSE event payload: ${error.message}`,
			cause: error,
			transient: false,
		})
	}
	return mapRawClientError(error, headers)
}

const isRetryableRawError = (error: SseConnectionError): boolean => {
	if (
		Predicate.isTagged(error, "IncompleteSseFrameError") ||
		Predicate.isTagged(error, "SseTimeoutError")
	) {
		return true
	}
	if (Schema.isSchemaError(error) || Predicate.isTagged(error, "SseError")) {
		return false
	}
	if (isApiErrorEnvelope(error)) {
		return isTransientHttpStatus(statusOfErrorType(error.error.type))
	}
	if (HttpClientError.isHttpClientError(error)) {
		const reason = error.reason
		if (reason._tag === "TransportError") {
			return isLostConnection(reason)
		}
		if (
			reason._tag === "StatusCodeError" ||
			reason._tag === "DecodeError" ||
			reason._tag === "EmptyBodyError"
		) {
			const status = reason.response.status
			return status === 200 || isTransientHttpStatus(status)
		}
		return false
	}
	return false
}

const timeoutMs = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0)

interface Follow {
	readonly onLost: Effect.Effect<void>
	readonly resumeAdvice: (cursor: string) => string | undefined
}

export const streamApiSse = <Event, E extends ApiSseError = ApiSseError>(
	config: ApiSseStreamConfig<Event, E>,
): Stream.Stream<Event, CheckfuSdkError> =>
	followSse(config, { onLost: Effect.void, resumeAdvice: () => undefined })

const followSse = <Event, E extends ApiSseError = ApiSseError>(
	config: ApiSseStreamConfig<Event, E>,
	follow: Follow,
): Stream.Stream<Event, CheckfuSdkError> => {
	const options = config.options
	const openTimeoutMs = timeoutMs(options?.openTimeoutMs ?? DEFAULT_SSE_OPEN_TIMEOUT_MS)
	const idleTimeoutMs = timeoutMs(options?.idleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS)
	const baseDelayMs = Math.max(0, options?.baseReconnectDelayMs ?? DEFAULT_SSE_RECONNECT_DELAY_MS)
	const errorBodyTimeoutMs = Math.max(
		1,
		options?.errorBodyTimeoutMs ?? DEFAULT_SSE_ERROR_BODY_TIMEOUT_MS,
	)
	const healthyIdleDurationMs = Math.max(
		0,
		options?.healthyIdleDurationMs ?? DEFAULT_SSE_HEALTHY_IDLE_DURATION_MS,
	)

	interface LoopState {
		cursor: string | undefined
		cursorFromHeader: boolean
		cursorReset: boolean
		hasAttempted: boolean
		attempt: number
		noProgressCloses: number
		retryDelayMs: number | undefined
		pendingDelayMs: number
		done: boolean
		notifiedOpen: boolean
	}

	const mayReconnect = (state: LoopState) =>
		state.attempt < maxSseReconnects(options?.maxReconnectAttempts, state.notifiedOpen)
	const giveUp = (state: LoopState, error: CheckfuSdkError) =>
		Effect.fail(
			gaveUp(
				error,
				state.notifiedOpen && state.cursor !== undefined
					? follow.resumeAdvice(state.cursor)
					: undefined,
			),
		)
	const reconnectAfter = (state: LoopState, delayMs: number) => {
		state.attempt += 1
		state.pendingDelayMs = delayMs
		return Effect.as(state.attempt === 1 ? follow.onLost : Effect.void, Stream.empty)
	}

	type ParsedSseItem =
		| { readonly _tag: "Data"; readonly data: string; readonly id: string | undefined }
		| { readonly _tag: "IdOnly"; readonly id: string }

	const openConnection = (loopState: LoopState): Stream.Stream<Event, CheckfuSdkError> =>
		Stream.unwrap(
			Effect.gen(function* () {
				if (loopState.pendingDelayMs > 0) {
					yield* Effect.sleep(Duration.millis(loopState.pendingDelayMs))
					loopState.pendingDelayMs = 0
				}

				const openedAtNanos = yield* Clock.monotonicTimeNanos
				const reconnect = loopState.hasAttempted
				loopState.hasAttempted = true

				const extraHeaders = !reconnect
					? options?.headers
					: loopState.cursor !== undefined
						? mergeHeaderMaps(options?.headers, {
								"last-event-id": loopState.cursorFromHeader
									? loopState.cursor
									: encodeEventId(loopState.cursor),
							})
						: loopState.cursorReset
							? mergeHeaderMaps(options?.headers, { "last-event-id": null })
							: options?.headers
				let lastResponse: HttpClientResponse.HttpClientResponse | undefined
				let unclaimedBody: HttpClientResponse.HttpClientResponse | undefined
				const scope = yield* Effect.scope
				yield* Effect.addFinalizer(() =>
					unclaimedBody === undefined ? Effect.void : cancelResponseBody(unclaimedBody),
				)
				const open = config.open({ reconnect, cursor: loopState.cursor }).pipe(
					Effect.provideService(CurrentRequestTransportMeta, {
						scope,
						...(extraHeaders === undefined ? {} : { headers: extraHeaders }),
						onResponse: (response) => {
							lastResponse = response
						},
					}),
				)
				const outcome = yield* Effect.result(
					openTimeoutMs === 0
						? open
						: open.pipe(
								Effect.timeoutOrElse({
									duration: Duration.millis(openTimeoutMs),
									orElse: () =>
										Effect.fail(new SseTimeoutError({ phase: "open", timeoutMs: openTimeoutMs })),
								}),
							),
				)

				if (outcome._tag === "Failure") {
					const rawErr = outcome.failure
					if (!isRetryableRawError(rawErr)) {
						return yield* Effect.fail(mapSseError(rawErr, lastResponse?.headers))
					}
					if (mayReconnect(loopState)) {
						const nowMillis = yield* Clock.currentTimeMillis
						const retryAfterMs = parseRetryAfterMs(lastResponse?.headers, nowMillis)
						const delayMs =
							retryAfterMs ??
							retryDisconnectDelayMs(baseDelayMs, loopState.retryDelayMs, loopState.attempt)
						return yield* reconnectAfter(loopState, delayMs)
					}
					return yield* giveUp(loopState, mapSseError(rawErr, lastResponse?.headers))
				}

				const response = outcome.success
				if (response.status === 204) {
					yield* cancelResponseBody(response)
					if (!loopState.notifiedOpen) {
						loopState.notifiedOpen = true
						if (options?.onOpen !== undefined) {
							yield* options.onOpen(204, response)
						}
					}
					loopState.done = true
					return Stream.empty
				}

				if (response.status !== 200) {
					const transient = isTransientHttpStatus(response.status)
					if (transient && mayReconnect(loopState)) {
						yield* cancelResponseBody(response)
						const nowMillis = yield* Clock.currentTimeMillis
						const retryAfterMs = parseRetryAfterMs(response.headers, nowMillis)
						const delayMs =
							retryAfterMs ??
							retryDisconnectDelayMs(baseDelayMs, loopState.retryDelayMs, loopState.attempt)
						return yield* reconnectAfter(loopState, delayMs)
					}
					const error = yield* decodeHttpErrorBody(response, errorBodyTimeoutMs)
					return yield* transient ? giveUp(loopState, error) : Effect.fail(error)
				}

				const contentType =
					(response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
				if (contentType !== "text/event-stream") {
					yield* cancelResponseBody(response)
					return yield* Effect.fail(
						new APIConnectionError({
							message: `Expected text/event-stream response, got "${contentType || "missing"}".`,
							transient: false,
						}),
					)
				}

				unclaimedBody = response
				if (!loopState.notifiedOpen) {
					loopState.notifiedOpen = true
					if (options?.onOpen !== undefined) {
						yield* options.onOpen(200, response)
					}
				}

				const cursorAtStart = loopState.cursor
				let sawDataEvent = false
				let sawTerminal = false
				let streamError: SseConnectionError | undefined
				let hasStreamError = false
				const healthTracker = makeSseFrameHealthTracker()
				let chunkEvents: Array<{ readonly data: string; readonly id: string | undefined }> = []
				const parser = Sse.makeParser((parsed) => {
					if (parsed._tag === "Retry") {
						loopState.retryDelayMs = serverRetryDelayMs(Duration.toMillis(parsed.duration))
					} else {
						chunkEvents.push({ data: parsed.data, id: parsed.id })
					}
				})

				const applyGenericFrameId = (id: string): void => {
					if (id === "") {
						loopState.cursor = undefined
						loopState.cursorFromHeader = false
						loopState.cursorReset = true
						return
					}
					const advances = config.isCursorAdvance
						? config.isCursorAdvance(loopState.cursor, id)
						: id !== loopState.cursor
					if (advances || id === loopState.cursor) {
						loopState.cursor = id
						loopState.cursorFromHeader = false
						loopState.cursorReset = false
					}
				}

				const stream = Stream.fromChannel(
					Channel.fromTransform((_, readerScope) =>
						Effect.gen(function* () {
							// Transfer ownership once the reader has registered its own finalizer.
							const pull = yield* Channel.toPullScoped(
								streamResponseBody(response).channel,
								readerScope,
							)
							unclaimedBody = undefined
							return pull
						}).pipe(Effect.uninterruptible),
					),
				)
				const body =
					idleTimeoutMs === 0
						? stream
						: stream.pipe(
								Stream.filter((chunk) => chunk.byteLength > 0),
								Stream.timeoutOrElse({
									duration: Duration.millis(idleTimeoutMs),
									orElse: () =>
										Stream.fail(new SseTimeoutError({ phase: "idle", timeoutMs: idleTimeoutMs })),
								}),
							)
				const parsedItems: Stream.Stream<
					ParsedSseItem,
					HttpClientError.HttpClientError | Sse.SseError | SseTimeoutError
				> = body.pipe(
					Stream.decodeText(),
					Stream.flatMap((chunk) =>
						Stream.unwrap(
							Effect.sync(() => {
								chunkEvents = []
								const trackerFrames = healthTracker.feed(chunk)
								const parseError = parser.feed(chunk)
								const items: Array<ParsedSseItem> = []
								let dataIndex = 0
								for (const frame of trackerFrames) {
									if (frame._tag === "Data") {
										const parsed = chunkEvents[dataIndex]
										if (parsed === undefined) {
											break
										}
										dataIndex += 1
										items.push({ _tag: "Data", data: parsed.data, id: parsed.id })
									} else if (config.getCursor === undefined) {
										items.push(frame)
									}
								}
								while (dataIndex < chunkEvents.length) {
									const parsed = chunkEvents[dataIndex]
									dataIndex += 1
									if (parsed !== undefined) {
										items.push({ _tag: "Data", data: parsed.data, id: parsed.id })
									}
								}
								const emitted =
									items.length > 0
										? Stream.fromIterable(items).pipe(Stream.rechunk(1))
										: Stream.empty
								return parseError !== undefined
									? Stream.concat(emitted, Stream.fail(parseError))
									: emitted
							}),
						),
					),
				)

				const eventsStream: Stream.Stream<Event, CheckfuSdkError> = parsedItems.pipe(
					Stream.mapEffect((item): Effect.Effect<Option.Option<Event>, CheckfuSdkError> => {
						if (item._tag === "IdOnly") {
							return Effect.sync(() => {
								applyGenericFrameId(item.id)
								return Option.none()
							})
						}
						return config.decodeEvent(item.data).pipe(
							Effect.map((event) => {
								sawDataEvent = true
								if (config.getCursor !== undefined) {
									const nextCursor = config.getCursor(event)
									if (nextCursor !== undefined) {
										const advances = config.isCursorAdvance
											? config.isCursorAdvance(loopState.cursor, nextCursor)
											: nextCursor !== loopState.cursor
										if (advances) {
											loopState.cursor = nextCursor
											loopState.cursorReset = false
										}
									}
								} else if (item.id !== undefined) {
									applyGenericFrameId(item.id)
								}
								if (config.isTerminal?.(event) === true) {
									sawTerminal = true
								}
								return Option.some(event)
							}),
						)
					}),
					Stream.flatMap((maybeEvent) =>
						Option.isSome(maybeEvent) ? Stream.succeed(maybeEvent.value) : Stream.empty,
					),
					Stream.takeUntil((event) => config.isTerminal?.(event) === true),
					Stream.catch((error) => {
						streamError = error
						hasStreamError = true
						return Stream.empty
					}),
				)

				const finalizeConnection: Stream.Stream<Event, CheckfuSdkError> = Stream.unwrap(
					Effect.gen(function* () {
						if (sawTerminal) {
							loopState.done = true
							return Stream.empty
						}
						const advancedCursor =
							loopState.cursor !== undefined &&
							loopState.cursor !== cursorAtStart &&
							(config.isCursorAdvance
								? config.isCursorAdvance(cursorAtStart, loopState.cursor)
								: true)
						const progressed =
							advancedCursor ||
							(config.getCursor === undefined && loopState.cursor === undefined && sawDataEvent)
						const elapsedMs = Number((yield* Clock.monotonicTimeNanos) - openedAtNanos) / 1_000_000
						const healthyIdle =
							!sawDataEvent &&
							!advancedCursor &&
							healthTracker.sawCompletedKeepalive() &&
							!healthTracker.hasIncompleteFrame() &&
							elapsedMs >= healthyIdleDurationMs

						if (!hasStreamError && healthTracker.hasIncompleteFrame()) {
							streamError = new IncompleteSseFrameError()
							hasStreamError = true
						}

						if (hasStreamError && streamError !== undefined) {
							if (isRetryableRawError(streamError)) {
								const stalled =
									Predicate.isTagged(streamError, "SseTimeoutError") && streamError.phase === "idle"
								if (progressed || (healthyIdle && !stalled)) {
									loopState.attempt = 0
									loopState.noProgressCloses = 0
								}
								if (!mayReconnect(loopState)) {
									return yield* giveUp(loopState, mapSseError(streamError, response.headers))
								}
								const delayMs = retryDisconnectDelayMs(
									baseDelayMs,
									loopState.retryDelayMs,
									loopState.attempt,
								)
								return yield* reconnectAfter(loopState, delayMs)
							}
							return yield* Effect.fail(mapSseError(streamError, response.headers))
						}

						if (progressed) {
							loopState.attempt = 0
							loopState.noProgressCloses = 0
							loopState.pendingDelayMs = loopState.retryDelayMs ?? 0
						} else if (healthyIdle) {
							loopState.attempt = 0
							loopState.noProgressCloses = 0
							const minIdleDelayMs = Math.min(Math.max(baseDelayMs, 1), 50)
							loopState.pendingDelayMs = Math.max(loopState.retryDelayMs ?? 0, minIdleDelayMs)
						} else {
							if (!mayReconnect(loopState)) {
								return yield* giveUp(
									loopState,
									new APIConnectionError({
										message:
											"The event stream closed without progress and exhausted its reconnect attempts.",
									}),
								)
							}
							const streak = loopState.noProgressCloses
							loopState.noProgressCloses = streak + 1
							return yield* reconnectAfter(
								loopState,
								Math.max(loopState.retryDelayMs ?? 0, noProgressBackoffMs(baseDelayMs, streak)),
							)
						}
						return Stream.empty
					}),
				)

				return Stream.concat(eventsStream, finalizeConnection)
			}),
		)

	return Stream.suspend(() => {
		const initialHeaderCursor =
			config.initialCursor === undefined && config.getCursor === undefined
				? lookupHeader(mergeHeaderMaps(config.defaultHeaders, options?.headers), "last-event-id")
				: undefined
		const cursorFromHeader =
			typeof initialHeaderCursor === "string" && initialHeaderCursor.length > 0
		const loopState: LoopState = {
			cursor: config.initialCursor ?? (cursorFromHeader ? initialHeaderCursor : undefined),
			cursorFromHeader,
			cursorReset: false,
			hasAttempted: false,
			attempt: 0,
			noProgressCloses: 0,
			retryDelayMs: undefined,
			pendingDelayMs: 0,
			done: false,
			notifiedOpen: false,
		}
		return Stream.unfold(loopState, (state) =>
			state.done ? Effect.undefined : Effect.succeed([openConnection(state), state] as const),
		).pipe(Stream.flatten)
	})
}

export function streamSessionEvents(
	api: CheckfuHttpApiClient,
	sessionId: string,
	params?: StreamSessionEventsParams & { readonly event_deltas?: undefined },
	options?: StreamSessionEventsOptions,
	defaultHeaders?: HeaderMap,
): Stream.Stream<SessionEvent | UnknownSessionEvent, CheckfuSdkError>
export function streamSessionEvents(
	api: CheckfuHttpApiClient,
	sessionId: string,
	params?: StreamSessionEventsParams,
	options?: StreamSessionEventsOptions,
	defaultHeaders?: HeaderMap,
): Stream.Stream<SessionStreamEvent | UnknownSessionEvent, CheckfuSdkError>
export function streamSessionEvents(
	api: CheckfuHttpApiClient,
	sessionId: string,
	params?: StreamSessionEventsParams,
	options?: StreamSessionEventsOptions,
	defaultHeaders?: HeaderMap,
): Stream.Stream<SessionStreamEvent | UnknownSessionEvent, CheckfuSdkError> {
	const after = params?.after
	const eventDeltas = params?.event_deltas?.slice()
	options = snapshotSessionStreamOptions(options)
	const baseHeaders = snapshotHeaders(defaultHeaders)
	return Stream.unwrap(
		Effect.gen(function* () {
			yield* forbidIdempotencyKey("sessions.events.stream", options, { headers: baseHeaders })
			const parsedSessionId = yield* Schema.decodeEffect(SessionId)(sessionId).pipe(
				Effect.mapError((err) => invalidRequest(`Invalid session_id: ${err.message}`)),
			)
			if (after !== undefined && (!Number.isInteger(after) || after < 0)) {
				return yield* Effect.fail(invalidRequest("after must be a non-negative integer."))
			}
			const effectiveInitialHeaders = mergeHeaderMaps(baseHeaders, options?.headers)
			const rawHeaderLastEventId = lookupHeader(effectiveInitialHeaders, "last-event-id")
			const headerLastEventId =
				typeof rawHeaderLastEventId === "string" && rawHeaderLastEventId.length > 0
					? rawHeaderLastEventId
					: undefined
			let effectiveCursor: number | undefined
			if (headerLastEventId !== undefined) {
				const parsedHeader = decodeCursorOption(headerLastEventId)
				effectiveCursor = Option.isSome(parsedHeader) ? parsedHeader.value : undefined
			} else {
				effectiveCursor = after
			}
			const sendQueryAfterOnInitialOpen = headerLastEventId === undefined
			let lastEmittedSeq: number | undefined = effectiveCursor
			const { onLost, resumeAdvice } = yield* SseFollow
			return followSse<SessionStreamEvent | UnknownSessionEvent>(
				{
					open: ({ cursor, reconnect }) =>
						api.sessions.streamEvents({
							params: { session_id: parsedSessionId },
							query: {
								...(sendQueryAfterOnInitialOpen && !reconnect && cursor !== undefined
									? { after: cursor }
									: {}),
								...(eventDeltas === undefined ? {} : { "event_deltas[]": eventDeltas }),
								...(params?.include === undefined ? {} : { include: params.include }),
							},
							responseMode: "response-only",
						}),
					decodeEvent: (rawData) =>
						decodeSessionStreamEvent(rawData).pipe(
							Effect.mapError(
								(err) =>
									new APIConnectionError({
										message: `Invalid SSE event payload: ${err.message}`,
										cause: err,
										transient: false,
									}),
							),
						),
					...(effectiveCursor !== undefined ? { initialCursor: String(effectiveCursor) } : {}),
					getCursor: (event) => ("seq" in event ? String(event.seq) : undefined),
					isCursorAdvance: (prev, next) => prev === undefined || Number(next) > Number(prev),
					isTerminal: (event) => event.type === "session.archived",
					defaultHeaders: baseHeaders,
					options,
				},
				{ onLost, resumeAdvice: (seq) => resumeAdvice(sessionId, seq) },
			).pipe(
				Stream.filter((event) => {
					if (!("seq" in event)) {
						return (eventDeltas?.length ?? 0) > 0
					}
					if (lastEmittedSeq !== undefined && event.seq <= lastEmittedSeq) {
						return false
					}
					lastEmittedSeq = event.seq
					return true
				}),
			)
		}),
	)
}
