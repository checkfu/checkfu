import { openSessionSocket } from "./SessionSocket.ts"
import type { SessionTransportOptions } from "./SessionSocket.ts"
import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIUserAbortError,
	BadRequestError,
	isCheckfuError,
	isTransientHttpStatus,
} from "./ErrorClasses.ts"
import type { CheckfuSdkError } from "./ErrorClasses.ts"
import { SESSION_STREAM_EVENT_DEFAULTS } from "./generated/ResponseDefaults.ts"
import { isJsonObject, parseJson } from "./JsonParse.ts"
import type { JsonObject, JsonValue } from "./JsonParse.ts"
import { MAX_QUERY_INTEGER } from "./Limits.ts"
import { applyDefaults } from "./ResponseDefaults.ts"
import {
	errorFromResponse,
	fetchOnce,
	isTransportFailure,
	sleep,
	timerDelay,
} from "./PromiseTransport.ts"
import type { PromiseSdkRuntime } from "./PromiseTransport.ts"
import {
	idempotencyKeyRefusal,
	lookupHeader,
	makeReadPacer,
	mergeHeaderMaps,
	parseRetryAfterMs,
	snapshotHeaders,
	validatePathSegment,
} from "./TransportCore.ts"
import type { HeaderMap, HeadersLike } from "./TransportCore.ts"

const DEFAULT_MAX_SSE_RECONNECTS = 5
const DEFAULT_SSE_RECONNECT_DELAY_MS = 250
const DEFAULT_SSE_ERROR_BODY_TIMEOUT_MS = 2000
const DEFAULT_SSE_HEALTHY_IDLE_DURATION_MS = 5000
const DEFAULT_SSE_OPEN_TIMEOUT_MS = 60_000
const DEFAULT_SSE_IDLE_TIMEOUT_MS = 60_000
const MAX_SSE_NO_PROGRESS_DELAY_MS = 5000
const MAX_SSE_ID_LINE_LENGTH = 10 * 1024 * 1024
const MAX_SSE_EVENT_SIZE = 10 * 1024 * 1024
const MAX_SESSION_ID_LENGTH = 256

/**
 * Fields each session event type this SDK version knows must carry, beyond `id`, `seq`, `type`,
 * `created_at` and `processed_at`. A test keeps this in step with the API's event schemas.
 */
export const SESSION_EVENT_REQUIRED_FIELDS = {
	"system.message": ["content"],
	"user.message": ["content"],
	"user.interrupt": [],
	"user.message_cancelled": ["cancelled_event_id"],
	"user.tool_confirmation": ["tool_use_id", "result"],
	"user.custom_tool_result": ["custom_tool_use_id", "content"],
	"session.status_running": ["turn"],
	"span.model_request_start": ["model_request_start_id"],
	"agent.tool_use": ["tool_use_id", "name", "input"],
	"agent.tool_result": ["tool_use_id", "content", "is_error"],
	"agent.mcp_tool_use": ["tool_use_id", "mcp_server_name", "name", "input"],
	"agent.mcp_tool_result": ["tool_use_id", "content", "is_error"],
	"agent.custom_tool_use": ["tool_use_id", "name", "input"],
	"agent.thinking": [],
	"agent.message": ["content"],
	"span.model_request_end": ["model_request_start_id", "model_usage", "is_error"],
	"session.status_idle": ["stop_reason", "turn", "stop_details"],
	"session.error": ["error"],
	"session.status_terminated": [],
	"session.archived": [],
	"session.subagent_idle": [
		"subagent_session_id",
		"subagent_turn",
		"subagent_stop_reason",
		"subagent_usage",
	],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>

type KnownSessionEventType = keyof typeof SESSION_EVENT_REQUIRED_FIELDS

const isKnownSessionEventType = (type: string): type is KnownSessionEventType =>
	Object.hasOwn(SESSION_EVENT_REQUIRED_FIELDS, type)

/** How an event stream reconnects and times out. */
export interface SseStreamOptions {
	readonly maxReconnectAttempts?: number | undefined
	readonly baseReconnectDelayMs?: number | undefined
	readonly errorBodyTimeoutMs?: number | undefined
	readonly healthyIdleDurationMs?: number | undefined
	readonly openTimeoutMs?: number | undefined
	readonly idleTimeoutMs?: number | undefined
	readonly headers?: HeadersLike | undefined
	readonly idempotencyKey?: undefined
}

export type SessionPreviewKind = string

export interface StreamSessionEventsParams {
	readonly after?: number | undefined
	readonly event_deltas?: ReadonlyArray<SessionPreviewKind> | undefined
	/** `thinking` returns the text of finished `agent.thinking` events. */
	readonly include?: "thinking" | undefined
}

export interface SessionStreamOptions extends SseStreamOptions, SessionTransportOptions {
	readonly allowUnknownEventTypes?: boolean | undefined
}

export type UnknownSessionEventJson = {
	readonly type: "unknown_event"
	readonly id: string
	readonly seq: number
	readonly event_type: string
	readonly raw: JsonObject
}

/** The response an event stream opened with. */
export type OnSseOpen = (status: 200 | 204, response: Response) => void | PromiseLike<void>

type ParsedSse =
	| { readonly _tag: "Event"; readonly id: string | undefined; readonly data: string }
	| { readonly _tag: "Retry"; readonly millis: number }

const makeSseParser = (onParse: (parsed: ParsedSse) => void) => {
	let isFirstChunk = true
	let pending: Array<string> = []
	let pendingLength = 0
	let discardTrailingNewline = false
	let lastEventId: string | undefined
	let data = ""

	const reset = () => {
		isFirstChunk = true
		pending = []
		pendingLength = 0
		discardTrailingNewline = false
		lastEventId = undefined
		data = ""
	}

	const parseLine = (line: string) => {
		if (line.length === 0) {
			const eventData = data
			data = ""
			if (eventData.length > 0) {
				onParse({ _tag: "Event", id: lastEventId, data: eventData.slice(0, -1) })
			}
			return
		}
		const colon = line.indexOf(":")
		let field = line
		let value = ""
		if (colon >= 0) {
			field = line.slice(0, colon)
			value = line.slice(line.charCodeAt(colon + 1) === 32 ? colon + 2 : colon + 1)
		}
		if (field === "data") {
			data += `${value}\n`
		} else if (field === "id" && !value.includes("\0")) {
			lastEventId = value
		} else if (field === "retry" && /^\d+$/u.test(value)) {
			onParse({ _tag: "Retry", millis: Number.parseInt(value, 10) })
		}
	}

	/** Parses a text chunk; returns an error message when an event grows past the size limit. */
	const feed = (input: string): string | undefined => {
		if (input.length === 0) {
			return undefined
		}
		let chunk = input
		if (isFirstChunk && chunk.startsWith("﻿")) {
			chunk = chunk.slice(1)
		}
		isFirstChunk = false
		const length = chunk.length
		let position = 0
		while (position < length) {
			if (discardTrailingNewline) {
				discardTrailingNewline = false
				if (chunk.charCodeAt(position) === 10) {
					position += 1
					continue
				}
			}
			let lineEnd = position
			while (lineEnd < length) {
				const code = chunk.charCodeAt(lineEnd)
				if (code === 13 || code === 10) {
					break
				}
				lineEnd += 1
			}
			if (lineEnd === length) {
				pending.push(chunk.slice(position))
				pendingLength += length - position
				break
			}
			discardTrailingNewline = chunk.charCodeAt(lineEnd) === 13
			let line = chunk.slice(position, lineEnd)
			if (pending.length > 0) {
				pending.push(line)
				line = pending.join("")
				pending = []
				pendingLength = 0
			}
			parseLine(line)
			position = lineEnd + 1
		}
		if (pendingLength + data.length > MAX_SSE_EVENT_SIZE) {
			reset()
			return `Pending SSE event exceeded the maximum size of ${MAX_SSE_EVENT_SIZE}`
		}
		return undefined
	}

	return { feed }
}

type TrackerFrame = { readonly _tag: "Data" } | { readonly _tag: "IdOnly"; readonly id: string }

const makeSseFrameHealthTracker = () => {
	let isFirstChunk = true
	let discardLf = false
	let inLine = false
	let lineIsComment = false
	let lineBuf = ""
	let hasPendingFrameField = false
	let frameHasData = false
	let frameIdUpdate: string | undefined
	let completedKeepalive = false

	const finishLine = (line: string, isComment: boolean, completed: Array<TrackerFrame>): void => {
		if (line.length === 0) {
			if (frameHasData) {
				completed.push({ _tag: "Data" })
			} else if (frameIdUpdate !== undefined) {
				completed.push({ _tag: "IdOnly", id: frameIdUpdate })
			}
			hasPendingFrameField = false
			frameHasData = false
			frameIdUpdate = undefined
			return
		}
		if (isComment) {
			completedKeepalive = true
			return
		}
		const colon = line.indexOf(":")
		const field = colon >= 0 ? line.slice(0, colon) : line
		if (field === "data") {
			frameHasData = true
			hasPendingFrameField = true
			return
		}
		if (field === "id") {
			const rawValue = colon >= 0 ? line.slice(colon + 1) : ""
			const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue
			if (!value.includes("\0")) {
				frameIdUpdate = value
			}
			hasPendingFrameField = true
			return
		}
		if (field !== "retry") {
			hasPendingFrameField = true
		}
	}

	const feed = (rawChunk: string): ReadonlyArray<TrackerFrame> => {
		const completed: Array<TrackerFrame> = []
		if (rawChunk.length === 0) {
			return completed
		}
		let chunk = rawChunk
		if (isFirstChunk && chunk.startsWith("﻿")) {
			chunk = chunk.slice(1)
		}
		isFirstChunk = false
		for (let i = 0; i < chunk.length; i++) {
			const code = chunk.charCodeAt(i)
			if (discardLf) {
				discardLf = false
				if (code === 10) {
					continue
				}
			}
			if (code === 13 || code === 10) {
				discardLf = code === 13
				finishLine(lineBuf, lineIsComment, completed)
				lineBuf = ""
				inLine = false
				lineIsComment = false
				continue
			}
			if (!inLine) {
				inLine = true
				lineIsComment = code === 58
			}
			if (
				lineBuf.length < 16 ||
				(lineBuf.startsWith("id:") && lineBuf.length < MAX_SSE_ID_LINE_LENGTH)
			) {
				lineBuf += chunk[i]
			}
		}
		return completed
	}

	return {
		feed,
		hasIncompleteFrame: () => hasPendingFrameField || (inLine && !lineIsComment),
		sawCompletedKeepalive: () => completedKeepalive,
	}
}

/** Why one connection of an event stream ended. */
type ConnectionFailure =
	| { readonly kind: "transport"; readonly error: CheckfuSdkError }
	| { readonly kind: "body"; readonly error: CheckfuSdkError }
	| { readonly kind: "timeout"; readonly phase: "open" | "idle"; readonly timeoutMs: number }
	| { readonly kind: "incomplete" }
	| { readonly kind: "parse"; readonly message: string }
	| { readonly kind: "fatal"; readonly error: CheckfuSdkError }

const isRetryable = (failure: ConnectionFailure): boolean =>
	failure.kind === "transport" ||
	failure.kind === "body" ||
	failure.kind === "timeout" ||
	failure.kind === "incomplete"

const toSdkError = (failure: ConnectionFailure): CheckfuSdkError => {
	switch (failure.kind) {
		case "timeout":
			return new APIConnectionTimeoutError({
				message:
					failure.phase === "open"
						? `The event stream did not open within ${failure.timeoutMs} ms.`
						: `The event stream received no data for ${failure.timeoutMs} ms.`,
			})
		case "incomplete":
			return new APIConnectionError({ message: "SSE stream closed with an incomplete SSE frame." })
		case "parse":
			return new APIConnectionError({
				message: `Event stream decode failed: ${failure.message}`,
				transient: false,
			})
		default:
			return failure.error
	}
}

const noProgressBackoffMs = (baseDelayMs: number, streak: number): number =>
	Math.min(Math.max(baseDelayMs, 1) * 2 ** Math.min(streak, 16), MAX_SSE_NO_PROGRESS_DELAY_MS)

const retryDisconnectDelayMs = (
	baseDelayMs: number,
	retryDelayMs: number | undefined,
	attempt: number,
): number => {
	const base = retryDelayMs !== undefined && retryDelayMs > 0 ? retryDelayMs : baseDelayMs
	return base * 2 ** Math.min(attempt, 16)
}

const clampTimeout = (value: number): number =>
	Number.isFinite(value) ? timerDelay(Math.max(0, value)) : 0

const encodeEventId = (id: string): string => {
	// Fetch accepts a ByteString header value. Each code unit carries one UTF-8 byte.
	const bytes = new TextEncoder().encode(id)
	let header = ""
	for (let offset = 0; offset < bytes.length; offset += 8192) {
		header += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
	}
	return header
}

const cancelBody = (response: Response): void => {
	if (response.body !== null && !response.bodyUsed) {
		void response.body.cancel().catch(() => undefined)
	}
}

const streamAborted = () => new APIUserAbortError({ message: "Event stream was aborted." })

export interface SseStreamConfig<Event> {
	/** Opens one connection. Throws a transport failure for a connection that never got a response. */
	readonly open: (context: {
		readonly reconnect: boolean
		readonly cursor: string | undefined
		readonly headers: HeaderMap | undefined
		readonly signal: AbortSignal
	}) => Promise<Response>
	/** Decodes one event's data. Throws the SDK error that ends the stream. */
	readonly decodeEvent: (rawData: string) => Event
	readonly initialCursor?: string | undefined
	readonly getCursor?: ((event: Event) => string | undefined) | undefined
	readonly isCursorAdvance?: ((prev: string | undefined, next: string) => boolean) | undefined
	readonly isTerminal?: ((event: Event) => boolean) | undefined
	readonly defaultHeaders?: HeaderMap | undefined
	readonly options?: SseStreamOptions | undefined
	readonly onOpen?: OnSseOpen | undefined
}

interface Timed<A> {
	readonly value?: A
	readonly timedOut: boolean
}

const withTimeout = async <A>(work: Promise<A>, ms: number): Promise<Timed<A>> => {
	if (ms === 0) {
		return { value: await work, timedOut: false }
	}
	let timer: ReturnType<typeof setTimeout> | undefined
	const deadline = new Promise<Timed<A>>((resolve) => {
		timer = setTimeout(() => resolve({ timedOut: true }), ms)
	})
	try {
		return await Promise.race([work.then((value) => ({ value, timedOut: false })), deadline])
	} finally {
		clearTimeout(timer)
	}
}

// Bytes reset the connection deadline. Only the current read may wait on it.
const makeIdleWatch = (ms: number) => {
	let timer: ReturnType<typeof setTimeout> | undefined
	let expired = false
	let wake: (() => void) | undefined
	const reset = () => {
		clearTimeout(timer)
		if (ms > 0) {
			timer = setTimeout(() => {
				expired = true
				wake?.()
			}, ms)
		}
	}
	const read = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
		if (ms === 0) {
			return reader.read()
		}
		if (expired) {
			return "idle" as const
		}
		const idle = Promise.withResolvers<"idle">()
		wake = () => idle.resolve("idle")
		try {
			return await Promise.race([reader.read(), idle.promise])
		} finally {
			wake = undefined
		}
	}
	reset()
	return { read, reset, clear: () => clearTimeout(timer) }
}

/**
 * Follows a server-sent event stream across reconnects: it resumes from the last cursor, backs off
 * on failures and stops at a terminal event, a 204 response or `signal`.
 */
export async function* streamSse<Event>(
	config: SseStreamConfig<Event>,
	signal: AbortSignal,
): AsyncGenerator<Event, void, undefined> {
	const options = config.options
	const openTimeoutMs = clampTimeout(options?.openTimeoutMs ?? DEFAULT_SSE_OPEN_TIMEOUT_MS)
	const idleTimeoutMs = clampTimeout(options?.idleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS)
	const maxReconnects = Math.max(0, options?.maxReconnectAttempts ?? DEFAULT_MAX_SSE_RECONNECTS)
	const baseDelayMs = Math.max(0, options?.baseReconnectDelayMs ?? DEFAULT_SSE_RECONNECT_DELAY_MS)
	const errorBodyTimeoutMs = timerDelay(
		Math.max(1, options?.errorBodyTimeoutMs ?? DEFAULT_SSE_ERROR_BODY_TIMEOUT_MS),
	)
	const healthyIdleDurationMs = Math.max(
		0,
		options?.healthyIdleDurationMs ?? DEFAULT_SSE_HEALTHY_IDLE_DURATION_MS,
	)
	const initialHeaderCursor =
		config.initialCursor === undefined && config.getCursor === undefined
			? lookupHeader(mergeHeaderMaps(config.defaultHeaders, options?.headers), "last-event-id")
			: undefined
	const startsFromHeader = typeof initialHeaderCursor === "string" && initialHeaderCursor.length > 0
	const state = {
		cursor: config.initialCursor ?? (startsFromHeader ? initialHeaderCursor : undefined),
		cursorFromHeader: startsFromHeader,
		cursorReset: false,
		hasAttempted: false,
		attempt: 0,
		noProgressCloses: 0,
		retryDelayMs: undefined as number | undefined,
		pendingDelayMs: 0,
		notifiedOpen: false,
	}
	const advances = (prev: string | undefined, next: string): boolean =>
		config.isCursorAdvance ? config.isCursorAdvance(prev, next) : next !== prev
	const scheduleRetry = (headers: Readonly<Record<string, string>> | undefined) => {
		const retryAfterMs = parseRetryAfterMs(headers, Date.now())
		state.pendingDelayMs =
			retryAfterMs ?? retryDisconnectDelayMs(baseDelayMs, state.retryDelayMs, state.attempt)
		state.attempt += 1
	}
	const notifyOpen = async (status: 200 | 204, response: Response): Promise<void> => {
		if (state.notifiedOpen || config.onOpen === undefined) {
			state.notifiedOpen = true
			return
		}
		state.notifiedOpen = true
		const onOpen = config.onOpen
		try {
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => reject(streamAborted())
				if (signal.aborted) {
					onAbort()
					return
				}
				signal.addEventListener("abort", onAbort, { once: true })
				Promise.resolve()
					.then(() => onOpen(status, response))
					.then(resolve, reject)
					.finally(() => signal.removeEventListener("abort", onAbort))
			})
		} catch (error) {
			cancelBody(response)
			throw error
		}
	}

	for (;;) {
		if (signal.aborted) {
			throw streamAborted()
		}
		if (state.pendingDelayMs > 0) {
			await sleep(state.pendingDelayMs, signal).catch(() => {
				throw streamAborted()
			})
			state.pendingDelayMs = 0
		}
		const openedAt = performance.now()
		const reconnect = state.hasAttempted
		state.hasAttempted = true
		const headers = !reconnect
			? snapshotHeaders(options?.headers)
			: state.cursor !== undefined
				? mergeHeaderMaps(options?.headers, {
						"last-event-id": state.cursorFromHeader ? state.cursor : encodeEventId(state.cursor),
					})
				: state.cursorReset
					? mergeHeaderMaps(options?.headers, { "last-event-id": null })
					: snapshotHeaders(options?.headers)

		const connection = new AbortController()
		let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined
		// A custom fetch's body may ignore the connection signal, so an abort also cancels the read.
		const onAbort = () => {
			connection.abort(signal.reason)
			void activeReader?.cancel().catch(() => undefined)
		}
		signal.addEventListener("abort", onAbort, { once: true })
		let response: Response | undefined
		try {
			let failure: ConnectionFailure | undefined
			try {
				const opened = await withTimeout(
					config.open({ reconnect, cursor: state.cursor, headers, signal: connection.signal }),
					openTimeoutMs,
				)
				if (opened.timedOut) {
					connection.abort()
					failure = { kind: "timeout", phase: "open", timeoutMs: openTimeoutMs }
				} else {
					response = opened.value
				}
			} catch (error) {
				if (signal.aborted) {
					throw streamAborted()
				}
				if (isTransportFailure(error)) {
					failure = { kind: "transport", error: error.error }
				} else {
					failure = { kind: "fatal", error: asStreamError(error) }
				}
			}
			if (failure !== undefined || response === undefined) {
				const reason = failure ?? { kind: "incomplete" as const }
				if (isRetryable(reason) && state.attempt < maxReconnects) {
					scheduleRetry(undefined)
					continue
				}
				throw toSdkError(reason)
			}

			if (response.status === 204) {
				cancelBody(response)
				await notifyOpen(204, response)
				return
			}
			if (response.status !== 200) {
				if (isTransientHttpStatus(response.status) && state.attempt < maxReconnects) {
					cancelBody(response)
					scheduleRetry(Object.fromEntries(response.headers))
					continue
				}
				throw await errorFromResponse(response, `HTTP ${response.status}`, errorBodyTimeoutMs)
			}
			const contentType =
				(response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? ""
			if (contentType !== "text/event-stream") {
				cancelBody(response)
				throw new APIConnectionError({
					message: `Expected text/event-stream response, got "${contentType || "missing"}".`,
					transient: false,
				})
			}
			await notifyOpen(200, response)

			const cursorAtStart = state.cursor
			let sawDataEvent = false
			let sawTerminal = false
			let streamFailure: ConnectionFailure | undefined
			const tracker = makeSseFrameHealthTracker()
			let chunkEvents: Array<{ readonly data: string; readonly id: string | undefined }> = []
			const parser = makeSseParser((parsed) => {
				if (parsed._tag === "Retry") {
					state.retryDelayMs = Math.max(0, Math.trunc(parsed.millis))
				} else {
					chunkEvents.push({ data: parsed.data, id: parsed.id })
				}
			})
			const applyFrameId = (id: string): void => {
				if (id === "") {
					state.cursor = undefined
					state.cursorFromHeader = false
					state.cursorReset = true
					return
				}
				if (advances(state.cursor, id) || id === state.cursor) {
					state.cursor = id
					state.cursorFromHeader = false
					state.cursorReset = false
				}
			}
			const emit = (event: Event, id: string | undefined): void => {
				sawDataEvent = true
				if (config.getCursor !== undefined) {
					const next = config.getCursor(event)
					if (next !== undefined && advances(state.cursor, next)) {
						state.cursor = next
						state.cursorReset = false
					}
				} else if (id !== undefined) {
					applyFrameId(id)
				}
				if (config.isTerminal?.(event) === true) {
					sawTerminal = true
				}
			}

			const body = response.body
			const reader = body?.getReader()
			activeReader = reader
			const decoder = new TextDecoder()
			const pace = makeReadPacer()
			const idle = makeIdleWatch(idleTimeoutMs)
			try {
				reading: for (;;) {
					if (reader === undefined) {
						break
					}
					await pace()
					if (signal.aborted) {
						throw streamAborted()
					}
					let next: ReadableStreamReadResult<Uint8Array>
					try {
						const read = await idle.read(reader)
						if (signal.aborted) {
							throw streamAborted()
						}
						if (read === "idle") {
							streamFailure = { kind: "timeout", phase: "idle", timeoutMs: idleTimeoutMs }
							break
						}
						next = read
					} catch (error) {
						if (signal.aborted) {
							throw streamAborted()
						}
						const url = response.url
						streamFailure = {
							kind: "body",
							error: new APIConnectionError({
								message: `Decode error (${response.status} GET ${url})`,
								cause: error,
							}),
						}
						break
					}
					if (next.done) {
						const tail = decoder.decode()
						if (tail.length > 0) {
							tracker.feed(tail)
							parser.feed(tail)
						}
						break
					}
					if (next.value.byteLength === 0) {
						continue
					}
					idle.reset()
					const text = decoder.decode(next.value, { stream: true })
					chunkEvents = []
					const frames = tracker.feed(text)
					const parseError = parser.feed(text)
					const items: Array<
						| { readonly _tag: "Data"; readonly data: string; readonly id: string | undefined }
						| { readonly _tag: "IdOnly"; readonly id: string }
					> = []
					let dataIndex = 0
					for (const frame of frames) {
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
					for (const item of items) {
						if (item._tag === "IdOnly") {
							applyFrameId(item.id)
							continue
						}
						let event: Event
						try {
							event = config.decodeEvent(item.data)
						} catch (error) {
							streamFailure = { kind: "fatal", error: asStreamError(error) }
							break reading
						}
						emit(event, item.id)
						// Time the consumer spends on an event is not server silence.
						idle.clear()
						yield event
						idle.reset()
						if (signal.aborted) {
							throw streamAborted()
						}
						if (sawTerminal) {
							break reading
						}
					}
					if (parseError !== undefined) {
						streamFailure = { kind: "parse", message: parseError }
						break
					}
				}
			} finally {
				idle.clear()
				if (reader !== undefined) {
					void reader.cancel().catch(() => undefined)
					reader.releaseLock()
				}
			}

			if (sawTerminal) {
				return
			}
			const advancedCursor =
				state.cursor !== undefined &&
				state.cursor !== cursorAtStart &&
				(config.isCursorAdvance ? config.isCursorAdvance(cursorAtStart, state.cursor) : true)
			const progressed =
				advancedCursor ||
				(config.getCursor === undefined && state.cursor === undefined && sawDataEvent)
			const elapsedMs = performance.now() - openedAt
			const healthyIdle =
				!sawDataEvent &&
				!advancedCursor &&
				tracker.sawCompletedKeepalive() &&
				elapsedMs >= healthyIdleDurationMs
			if (streamFailure === undefined && tracker.hasIncompleteFrame()) {
				streamFailure = { kind: "incomplete" }
			}
			if (streamFailure !== undefined) {
				if (!isRetryable(streamFailure)) {
					throw toSdkError(streamFailure)
				}
				if (progressed || healthyIdle) {
					state.attempt = 0
					state.noProgressCloses = 0
				}
				if (!(state.attempt < maxReconnects)) {
					throw toSdkError(streamFailure)
				}
				state.pendingDelayMs = retryDisconnectDelayMs(
					baseDelayMs,
					state.retryDelayMs,
					state.attempt,
				)
				state.attempt += 1
				continue
			}
			if (progressed) {
				state.attempt = 0
				state.noProgressCloses = 0
				state.pendingDelayMs = state.retryDelayMs ?? 0
			} else if (healthyIdle) {
				state.attempt = 0
				state.noProgressCloses = 0
				const minIdleDelayMs = Math.min(Math.max(baseDelayMs, 1), 50)
				state.pendingDelayMs = Math.max(state.retryDelayMs ?? 0, minIdleDelayMs)
			} else {
				if (!(state.attempt < maxReconnects)) {
					throw new APIConnectionError({
						message:
							"The event stream closed without progress and exhausted its reconnect attempts.",
					})
				}
				state.attempt += 1
				const streak = state.noProgressCloses
				state.noProgressCloses = streak + 1
				state.pendingDelayMs = Math.max(
					state.retryDelayMs ?? 0,
					noProgressBackoffMs(baseDelayMs, streak),
				)
			}
		} finally {
			signal.removeEventListener("abort", onAbort)
			connection.abort()
		}
	}
}

const asStreamError = (error: unknown): CheckfuSdkError => {
	if (isCheckfuError(error)) {
		return error
	}
	return new APIConnectionError({
		message: error instanceof Error ? error.message : String(error),
		cause: error,
		transient: false,
	})
}

const invalidPayload = (message: string, cause?: unknown) =>
	new APIConnectionError({
		message: `Invalid SSE event payload: ${message}`,
		cause,
		transient: false,
	})

const parseEventJson = (raw: string): JsonObject => {
	let parsed: JsonValue
	try {
		parsed = parseJson(raw)
	} catch (error) {
		throw invalidPayload(error instanceof Error ? error.message : String(error), error)
	}
	if (!isJsonObject(parsed) || typeof parsed["type"] !== "string") {
		throw invalidPayload("Expected an object with a string type")
	}
	return parsed
}

const isPositiveInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0

const isNonNegativeInt = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const checkKnownEvent = (event: JsonObject, type: KnownSessionEventType): void => {
	const required: ReadonlyArray<string> = SESSION_EVENT_REQUIRED_FIELDS[type]
	if (
		typeof event["id"] !== "string" ||
		!isPositiveInt(event["seq"]) ||
		typeof event["created_at"] !== "string" ||
		!(event["processed_at"] === null || typeof event["processed_at"] === "string")
	) {
		throw invalidPayload(
			`A ${type} event needs a string id, a positive integer seq, created_at and processed_at`,
		)
	}
	const missing = required.filter((field) => event[field] === undefined)
	if (missing.length > 0) {
		throw invalidPayload(`A ${type} event is missing ${missing.join(", ")}`)
	}
}

const PREVIEW_EVENT_TYPES = new Set(["agent.message", "agent.thinking"])

const decodePreview = (event: JsonObject) => {
	if (event["type"] === "event_start") {
		const started = event["event"]
		if (
			!isJsonObject(started) ||
			typeof started["id"] !== "string" ||
			typeof started["type"] !== "string" ||
			!PREVIEW_EVENT_TYPES.has(started["type"])
		) {
			throw invalidPayload("An event_start frame needs an event with an id and a preview type")
		}
		return event
	}
	const delta = event["delta"]
	const content = isJsonObject(delta) ? delta["content"] : undefined
	const index = isJsonObject(delta) ? (delta["index"] ?? 0) : undefined
	if (
		typeof event["event_id"] !== "string" ||
		!isJsonObject(delta) ||
		delta["type"] !== "content_delta" ||
		!isNonNegativeInt(index) ||
		!isJsonObject(content) ||
		content["type"] !== "text" ||
		typeof content["text"] !== "string"
	) {
		throw invalidPayload("An event_delta frame needs an event_id and a text content_delta")
	}
	return { ...event, delta: { ...delta, index } }
}

/** Decodes one session event; with `allowUnknown`, a type this SDK does not know comes back as `unknown_event`. */
export const decodeSessionEventJson = (
	raw: string,
	allowUnknown: boolean,
): JsonObject | UnknownSessionEventJson => {
	const parsed = parseEventJson(raw)
	const filled = applyDefaults(SESSION_STREAM_EVENT_DEFAULTS, parsed)
	const event = isJsonObject(filled) ? filled : parsed
	const type = String(event["type"])
	if (type === "event_start" || type === "event_delta") {
		return decodePreview(event)
	}
	if (isKnownSessionEventType(type)) {
		checkKnownEvent(event, type)
		return event
	}
	if (!allowUnknown) {
		throw invalidPayload(`Unknown event type ${JSON.stringify(type)}`)
	}
	const id = event["id"]
	const seq = event["seq"]
	if (type.length === 0 || typeof id !== "string" || id.length === 0 || !isNonNegativeInt(seq)) {
		throw invalidPayload("An unknown event needs a type, an id and a non-negative integer seq")
	}
	return { type: "unknown_event", id, seq, event_type: type, raw: event }
}

const invalidParameter = (message: string) =>
	new BadRequestError({ status: 400, errorType: "invalid_request_error", message })

const parseCursor = (value: string): number | undefined => {
	if (!/^\d{1,15}$/u.test(value)) {
		return undefined
	}
	const cursor = Number(value)
	return cursor <= MAX_QUERY_INTEGER ? cursor : undefined
}

const seqOf = (event: JsonObject): number | undefined => {
	const seq = event["seq"]
	return typeof seq === "number" ? seq : undefined
}

/**
 * A session's event stream: it resumes after `after` (or a `Last-Event-ID` header), skips events
 * already delivered across reconnects and ends at `session.archived`.
 */
export async function* streamSessionEvents(
	runtime: PromiseSdkRuntime,
	sessionId: string,
	params: StreamSessionEventsParams | undefined,
	options: SessionStreamOptions | undefined,
	signal: AbortSignal,
	onOpen?: OnSseOpen,
): AsyncGenerator<JsonObject, void, undefined> {
	const after = params?.after
	const eventDeltas = params?.event_deltas?.slice()
	const headers = snapshotHeaders(options?.headers)
	const refusal = idempotencyKeyRefusal("sessions.events.stream", options, {
		headers: runtime.config.defaultHeaders,
	})
	if (refusal !== undefined) {
		throw refusal
	}
	const pathError =
		typeof sessionId === "string" && sessionId.length <= MAX_SESSION_ID_LENGTH
			? validatePathSegment(sessionId, "session_id")
			: "Invalid session_id: expected a single path segment of at most 256 characters."
	if (pathError !== undefined) {
		throw invalidParameter(pathError)
	}
	if (after !== undefined && (!Number.isInteger(after) || after < 0)) {
		throw invalidParameter("after must be a non-negative integer.")
	}
	const rawHeaderCursor = lookupHeader(
		mergeHeaderMaps(runtime.config.defaultHeaders, headers),
		"last-event-id",
	)
	const headerCursor =
		typeof rawHeaderCursor === "string" && rawHeaderCursor.length > 0 ? rawHeaderCursor : undefined
	const effectiveCursor = headerCursor === undefined ? after : parseCursor(headerCursor)
	const sendAfterOnFirstOpen = headerCursor === undefined
	let lastEmittedSeq = effectiveCursor
	const allowUnknown = options?.allowUnknownEventTypes === true
	const path = `/v1/sessions/${encodeURIComponent(sessionId)}/events/stream`
	const events = streamSse<JsonObject>(
		{
			open: ({ cursor, reconnect, headers: connectionHeaders, signal: connectionSignal }) =>
				fetchOnce(
					runtime,
					{
						method: "GET",
						path,
						query: [
							...(eventDeltas ?? []).map((kind) => ["event_deltas[]", kind] as const),
							...(params?.include === undefined ? [] : [["include", params.include] as const]),
							...(sendAfterOnFirstOpen && !reconnect && cursor !== undefined
								? [["after", cursor] as const]
								: []),
						],
						headers: connectionHeaders,
						label: "checkfu.sessions.events.stream",
						safety: "idempotent",
					},
					connectionSignal,
					options?.transport === "websocket"
						? openSessionSocket(sessionId, options.onToolChannel)
						: undefined,
				),
			decodeEvent: (raw) => decodeSessionEventJson(raw, allowUnknown),
			...(effectiveCursor === undefined ? {} : { initialCursor: String(effectiveCursor) }),
			getCursor: (event) => {
				const seq = seqOf(event)
				return seq === undefined ? undefined : String(seq)
			},
			isCursorAdvance: (prev, next) => prev === undefined || Number(next) > Number(prev),
			isTerminal: (event) => event["type"] === "session.archived",
			defaultHeaders: runtime.config.defaultHeaders,
			options: { ...options, headers },
			onOpen,
		},
		signal,
	)
	for await (const event of events) {
		const seq = seqOf(event)
		if (seq === undefined) {
			if ((eventDeltas?.length ?? 0) > 0) {
				yield event
			}
			continue
		}
		if (lastEmittedSeq !== undefined && seq <= lastEmittedSeq) {
			continue
		}
		lastEmittedSeq = seq
		yield event
	}
}
