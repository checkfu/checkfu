import { errorBodyLimit } from "./ErrorBodyLimit.ts"
import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIUserAbortError,
	BadRequestError,
	CheckfuConfigError,
	fromApiErrorEnvelope,
	isAPIStatusError,
	isCheckfuError,
	makeApiStatusError,
	parseApiErrorEnvelope,
} from "./ErrorClasses.ts"
import type { CheckfuSdkError } from "./ErrorClasses.ts"
import { idempotencyHeaderError } from "./IdempotencyKey.ts"
import { parseJson } from "./JsonParse.ts"
import type { JsonValue } from "./JsonParse.ts"
import { durationMillis, formatMillis } from "./TimeoutInput.ts"
import type { DurationInput } from "./TimeoutInput.ts"
import {
	afterUncertainAttempt,
	attemptMayBeDone,
	computeRetryDelayMs,
	connectionFailureMessage,
	hasRequestKey,
	idempotencyKeyRefusal,
	isRedirectStatus,
	keyFunctionAnswerError,
	lookupHeader,
	makeReadPacer,
	mergeHeaderMaps,
	parseRetryAfterMs,
	shouldRetryError,
	timeoutMessage,
	toHeaderMap,
} from "./TransportCore.ts"
import type {
	FetchRequestOptions,
	HeaderMap,
	HeadersLike,
	KeyOptions,
	Logger,
	RetrySafety,
} from "./TransportCore.ts"

const ERROR_BODY_TIMEOUT_MS = 2000

/** Options every Promise request method takes. */
export interface PromiseRequestOptions<Key extends string = string> {
	readonly headers?: HeadersLike | undefined
	readonly timeout?: DurationInput | null | undefined
	readonly maxRetries?: number | undefined
	readonly idempotencyKey?: Key | undefined
	readonly signal?: AbortSignal | undefined
}

/** A timeout that was not a duration when its options were snapshotted. */
export const INVALID_TIMEOUT: unique symbol = Symbol("checkfu.invalidTimeout")

/** Request options as the transport reads them: a snapshotted timeout may be marked invalid. */
export interface TransportRequestOptions<Key extends string = string> extends Omit<
	PromiseRequestOptions<Key>,
	"timeout"
> {
	readonly timeout?: DurationInput | null | typeof INVALID_TIMEOUT | undefined
}

export interface TransportConfig {
	readonly apiKey: string | (() => Promise<string>)
	readonly baseURL: string
	readonly maxRetries: number
	/** Milliseconds; null waits forever. */
	readonly timeoutMs: number | null
	/** Caller default headers with the workspace header, without the SDK's own. */
	readonly defaultHeaders: HeaderMap | undefined
	readonly platformHeaders: HeaderMap
	readonly autoIdempotencyKey: boolean
	readonly fetch: typeof globalThis.fetch | undefined
	readonly fetchOptions: FetchRequestOptions | undefined
	readonly logger: Logger
}

/** The configured transport a client's resources send requests through. */
export interface PromiseSdkRuntime {
	readonly config: TransportConfig
	/** Aborted when the client closes. */
	readonly lifecycle: AbortSignal
}

export const makePromiseSdkRuntime = (
	config: TransportConfig,
	lifecycle: AbortSignal,
): PromiseSdkRuntime => ({ config, lifecycle })

/** A request ready to send: everything but the auth header and per-attempt signal. */
export interface PreparedRequest {
	readonly errorBodyBytes?: number
	readonly method: string
	/** Path from the base URL, starting with `/`, without the query. */
	readonly path: string
	readonly query?: ReadonlyArray<readonly [string, string]> | undefined
	readonly body?: Uint8Array | undefined
	readonly contentType?: string | undefined
	readonly accept?: string | undefined
	/** Per-call headers; a null value removes a default. */
	readonly headers?: HeaderMap | undefined
	readonly label: string
	readonly safety: RetrySafety
}

/** A received response the caller has read. */
export interface SentResponse<A> {
	readonly data: A
	readonly response: Response
	readonly status: number
	readonly headers: Readonly<Record<string, string>>
	readonly requestId: string | undefined
}

export interface ReadContext {
	/** Aborted when the attempt times out, the caller aborts or the client closes. */
	readonly signal: AbortSignal
}

export type ResponseReader<A> = (response: Response, context: ReadContext) => Promise<A>

const headerRecord = (headers: Headers): Readonly<Record<string, string>> =>
	Object.fromEntries(headers)

const requestIdOf = (headers: Readonly<Record<string, string>>): string | undefined =>
	headers["request-id"] ?? headers["x-request-id"]

export const abortedError = () => new APIUserAbortError({ message: "Request was aborted." })

/** Settles after `ms`, or rejects with an abort error when the signal aborts first. */
export const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(abortedError())
			return
		}
		const onAbort = () => {
			clearTimeout(timer)
			reject(abortedError())
		}
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort)
			resolve()
		}, ms)
		signal.addEventListener("abort", onAbort, { once: true })
	})

const randomUnit = (): number => {
	const [value = 0] = crypto.getRandomValues(new Uint32Array(1))
	return (value % 1000) / 1000
}

/** A fresh `sdk_<24 hex>` idempotency key. */
export const generateIdempotencyKey = (): string =>
	`sdk_${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("")}`

/** The retry budget for one call, or the configuration error for an invalid one. */
export const resolveMaxRetries = (value: number | undefined, fallback: number): number => {
	const resolved = value ?? fallback
	if (!Number.isInteger(resolved) || resolved < 0) {
		throw new CheckfuConfigError({
			message: `Invalid maxRetries (${String(resolved)}). Expected a non-negative integer.`,
		})
	}
	return resolved
}

/** Node and browsers store single timer delays as signed 32-bit milliseconds. */
export const timerDelay = (millis: number): number => {
	if (!Number.isFinite(millis) || millis > 2_147_483_647) {
		throw new CheckfuConfigError({
			message: "Timer delay must be finite and at most 2147483647 milliseconds.",
		})
	}
	return millis
}

/** The per-attempt timeout in milliseconds (null for none), or the configuration error for an invalid one. */
export const resolveTimeoutMs = (
	override: DurationInput | null | typeof INVALID_TIMEOUT | undefined,
	fallback: number | null,
): number | null => {
	if (override === undefined) {
		return fallback
	}
	if (override === null) {
		return null
	}
	const millis = override === INVALID_TIMEOUT ? undefined : durationMillis(override)
	if (millis === undefined) {
		throw new CheckfuConfigError({ message: "Invalid timeout duration." })
	}
	if (millis === Infinity) {
		return null
	}
	if (!(millis > 0)) {
		throw new CheckfuConfigError({ message: "Timeout must be a positive duration or null." })
	}
	return timerDelay(millis)
}

const invalidRequest = (message: string) =>
	new BadRequestError({ status: 400, errorType: "invalid_request_error", message })

export const checkedKey = (key: string): string => {
	const error = idempotencyHeaderError(key)
	if (error !== undefined) {
		throw invalidRequest(`Invalid idempotencyKey: ${error}.`)
	}
	return key
}

/**
 * The idempotency key a write sends: a per-call header, then `idempotencyKey`, then a generated one
 * unless automatic keys are off.
 */
export const resolveCallIdempotencyKey = (
	config: TransportConfig,
	options: KeyOptions | undefined,
	automatic = config.autoIdempotencyKey,
): string | undefined => {
	const perCallHeader = lookupHeader(options?.headers, "idempotency-key")
	if (perCallHeader !== undefined) {
		return perCallHeader === null ? undefined : checkedKey(perCallHeader)
	}
	if (options?.idempotencyKey !== undefined) {
		return checkedKey(options.idempotencyKey)
	}
	if (!automatic || lookupHeader(config.defaultHeaders, "idempotency-key") === null) {
		return undefined
	}
	return checkedKey(generateIdempotencyKey())
}

export const resolveRequiredIdempotencyKey = (
	config: TransportConfig,
	options: KeyOptions | undefined,
): string => {
	const key = resolveCallIdempotencyKey(config, options, false)
	if (key === undefined) {
		throw invalidRequest(
			"This operation needs an idempotencyKey you keep: resending the request with the same key returns what the first request created.",
		)
	}
	return key
}

export const forbidIdempotencyKey = (operation: string, options: KeyOptions | undefined): void => {
	const refusal = idempotencyKeyRefusal(operation, options)
	if (refusal !== undefined) {
		throw refusal
	}
}

/** The request's headers with the resolved key set, or removed when there is none. */
export const withKeyHeader = (
	headers: HeadersLike | undefined,
	key: string | undefined,
): HeaderMap | undefined => mergeHeaderMaps(headers, { "idempotency-key": key ?? null })

const cancelBody = (response: Response): void => {
	if (response.body !== null && !response.bodyUsed) {
		void response.body.cancel().catch(() => undefined)
	}
}

/** Reads at most `maxBytes` of a body as text within `timeoutMs`, appending `…` when cut short. */
export const readBoundedText = async (
	response: Response,
	maxBytes: number,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<string> => {
	const body = response.body
	if (body === null || response.bodyUsed || body.locked) {
		return ""
	}
	const reader = body.getReader()
	const chunks: Array<Uint8Array> = []
	let total = 0
	let truncated = false
	let timedOut = false
	const deadline = Promise.withResolvers<void>()
	const stop = () => {
		timedOut = true
		deadline.resolve()
	}
	const timer = setTimeout(stop, timeoutMs)
	signal?.addEventListener("abort", stop, { once: true })
	const pace = makeReadPacer()
	const read = async () => {
		for (;;) {
			await pace()
			if (timedOut) {
				return
			}
			const next = await reader.read()
			if (next.done || timedOut) {
				return
			}
			const chunk = next.value
			if (total + chunk.byteLength > maxBytes) {
				const remaining = maxBytes - total
				if (remaining > 0) {
					chunks.push(chunk.subarray(0, remaining))
					total += remaining
				}
				truncated = true
				return
			}
			chunks.push(chunk)
			total += chunk.byteLength
		}
	}
	try {
		await Promise.race([read().catch(() => undefined), deadline.promise])
	} finally {
		clearTimeout(timer)
		signal?.removeEventListener("abort", stop)
		void reader.cancel().catch(() => undefined)
		reader.releaseLock()
	}
	if (total === 0) {
		return ""
	}
	const merged = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		merged.set(chunk, offset)
		offset += chunk.byteLength
	}
	const decoded = new TextDecoder().decode(merged)
	return truncated || timedOut ? `${decoded}…` : decoded
}

const parseJsonOrUndefined = (text: string): JsonValue | undefined => {
	try {
		return parseJson(text)
	} catch {
		return undefined
	}
}

/** The SDK error for a non-2xx response, read from its body. */
export const errorFromResponse = async (
	response: Response,
	fallbackMessage: string,
	timeoutMs = ERROR_BODY_TIMEOUT_MS,
	signal?: AbortSignal,
	maxBytes = errorBodyLimit(),
): Promise<CheckfuSdkError> => {
	const headers = headerRecord(response.headers)
	const bodyText = await readBoundedText(response, maxBytes, timeoutMs, signal)
	const envelope = parseApiErrorEnvelope(parseJsonOrUndefined(bodyText))
	if (envelope !== undefined) {
		return fromApiErrorEnvelope(envelope, { status: response.status, headers })
	}
	const detail = bodyText.trim()
	if (detail.length === 0) {
		return makeApiStatusError(response.status, fallbackMessage, {
			headers,
			requestId: requestIdOf(headers),
		})
	}
	const firstLine = detail.split(/\r?\n/u, 1)[0] ?? detail
	return makeApiStatusError(
		response.status,
		`HTTP ${response.status}: ${firstLine.slice(0, 300)}`,
		{
			headers,
			requestId: requestIdOf(headers),
			body: detail,
		},
	)
}

/** An error thrown while a response is read, as the SDK error it stands for. */
export const asSdkError = (error: unknown): CheckfuSdkError => {
	if (isCheckfuError(error)) {
		return error
	}
	if (error instanceof Error) {
		return new APIConnectionError({ message: error.message, cause: error })
	}
	return new APIConnectionError({ message: String(error), cause: error })
}

const resolveBearer = async (apiKey: () => Promise<string>, describe: string): Promise<string> => {
	const failure = (cause: unknown) =>
		new TransportFailure(
			new APIConnectionError({
				message: `Request failed: Transport: The apiKey function did not provide an API key (${describe})`,
				cause,
			}),
		)
	let key: unknown
	try {
		key = await apiKey()
	} catch (error) {
		throw failure(error)
	}
	const trimmed = typeof key === "string" ? key.trim() : ""
	if (trimmed.length === 0) {
		throw failure(keyFunctionAnswerError(key))
	}
	return trimmed
}

const applyHeaders = (target: Headers, headers: HeadersLike | undefined): void => {
	const map = toHeaderMap(headers)
	if (map === undefined) {
		return
	}
	for (const [key, value] of Object.entries(map)) {
		if (value === null) {
			target.delete(key)
		} else if (value !== undefined) {
			target.set(key, value)
		}
	}
}

const urlOf = (config: TransportConfig, request: PreparedRequest): string => {
	const base = `${config.baseURL}${request.path}`
	if (request.query === undefined || request.query.length === 0) {
		return base
	}
	return `${base}?${new URLSearchParams(request.query.map(([key, value]) => [key, value])).toString()}`
}

/** A request that never got a response: the connection failed or the API key was unavailable. */
export class TransportFailure extends Error {
	readonly _tag = "TransportFailure"
	readonly error: APIConnectionError
	constructor(error: APIConnectionError) {
		super(error.message, { cause: error })
		this.error = error
	}
}

export const isTransportFailure = (value: unknown): value is TransportFailure =>
	typeof value === "object" &&
	value !== null &&
	"_tag" in value &&
	value._tag === "TransportFailure"

const TIMEOUT = Symbol("timeout")

/** Links signals: the result aborts when any input aborts, and `release` unhooks it. */
export interface LinkedSignals {
	readonly controller: AbortController
	readonly release: () => void
}

export const linkSignals = (signals: ReadonlyArray<AbortSignal | undefined>): LinkedSignals => {
	const controller = new AbortController()
	const hooks: Array<() => void> = []
	for (const signal of signals) {
		if (signal === undefined) {
			continue
		}
		if (signal.aborted) {
			controller.abort(signal.reason)
			continue
		}
		const onAbort = () => controller.abort(signal.reason)
		signal.addEventListener("abort", onAbort, { once: true })
		hooks.push(() => signal.removeEventListener("abort", onAbort))
	}
	return {
		controller,
		release: () => {
			for (const unhook of hooks) {
				unhook()
			}
		},
	}
}

const settleOnAbort = <A>(
	pending: Promise<A>,
	signal: AbortSignal,
	onLate?: (value: A) => void,
): Promise<A> =>
	new Promise<A>((resolve, reject) => {
		const onAbort = () => reject(signal.reason)
		if (signal.aborted) {
			onAbort()
		} else {
			signal.addEventListener("abort", onAbort, { once: true })
		}
		pending.then(
			(value) => {
				signal.removeEventListener("abort", onAbort)
				if (signal.aborted) {
					onLate?.(value)
				}
				resolve(value)
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort)
				reject(error)
			},
		)
	})

/**
 * Sends one HTTP request with the client's auth and headers. A redirect becomes the status error it
 * stands for; a request that gets no response throws a `TransportFailure`.
 */
export const fetchOnce = async (
	runtime: PromiseSdkRuntime,
	request: PreparedRequest,
	signal: AbortSignal,
	socket?: (url: string, headers: Headers, signal: AbortSignal) => Promise<Response>,
	safeToRepeat = false,
): Promise<Response> => {
	const { config } = runtime
	const send = config.fetch ?? ((input, init) => globalThis.fetch(input, init))
	const url = urlOf(config, request)
	const describe = `${request.method} ${config.baseURL}${request.path}`
	const headers = new Headers()
	applyHeaders(headers, config.platformHeaders)
	applyHeaders(headers, config.defaultHeaders)
	applyHeaders(headers, request.headers)
	signal.throwIfAborted()
	const bearer =
		typeof config.apiKey === "function"
			? await settleOnAbort(resolveBearer(config.apiKey, describe), signal)
			: config.apiKey
	headers.set("authorization", `Bearer ${bearer}`)
	if (request.accept !== undefined && !headers.has("accept")) {
		headers.set("accept", request.accept)
	}
	if (request.body !== undefined && request.contentType !== undefined) {
		headers.set("content-type", request.contentType)
	}
	config.logger.debug(`checkfu: ${request.method} ${url}`)
	let response: Response
	try {
		signal.throwIfAborted()
		response = await settleOnAbort(
			socket
				? socket(url, headers, signal)
				: send(url, {
						...config.fetchOptions,
						method: request.method,
						headers,
						...(request.body === undefined ? {} : { body: request.body.slice() }),
						redirect: "manual",
						signal,
					}),
			signal,
			cancelBody,
		)
	} catch (error) {
		if (signal.aborted) {
			throw error
		}
		throw new TransportFailure(
			new APIConnectionError({
				message: connectionFailureMessage(error, describe, safeToRepeat),
				cause: error,
			}),
		)
	}
	if (signal.aborted) {
		cancelBody(response)
		throw signal.reason
	}
	const responseHeaders = headerRecord(response.headers)
	config.logger.debug(
		`checkfu: ${request.method} ${url} -> ${response.status}`,
		requestIdOf(responseHeaders) ?? "",
	)
	if (isRedirectStatus(response.status)) {
		cancelBody(response)
		throw makeApiStatusError(
			response.status,
			`HTTP ${response.status}: StatusCode: Unexpected HTTP ${response.status} redirect (redirects are not followed). Check baseURL. (${response.status} ${describe})`,
			{ headers: responseHeaders, requestId: requestIdOf(responseHeaders) },
		)
	}
	return response
}

/**
 * Sends a request with the client's auth, headers, retries and timeout, then reads the response
 * with `read`. A non-2xx status (other than any `accept` allows) becomes the SDK error it stands for.
 */
export const sendRequest = async <A>(
	runtime: PromiseSdkRuntime,
	request: PreparedRequest,
	options: TransportRequestOptions | undefined,
	read: ResponseReader<A>,
	accept: (status: number) => boolean = (status) => status >= 200 && status < 300,
): Promise<SentResponse<A>> => {
	const { config, lifecycle } = runtime
	const signal = options?.signal
	const maxRetries = resolveMaxRetries(options?.maxRetries, config.maxRetries)
	const timeoutMs = resolveTimeoutMs(options?.timeout, config.timeoutMs)
	const describe = `${request.method} ${config.baseURL}${request.path}`
	// The caller can repeat a write with its own key. It never sees a generated one.
	const callerKeyed = hasRequestKey(options)
	const uncertainMethod = callerKeyed ? undefined : request.method

	const attempt = async (): Promise<SentResponse<A>> => {
		const { controller, release } = linkSignals([signal, lifecycle])
		let received: Response | undefined
		let timer: ReturnType<typeof setTimeout> | undefined
		if (timeoutMs !== null) {
			timer = setTimeout(() => controller.abort(TIMEOUT), timeoutMs)
		}
		try {
			const response = await fetchOnce(runtime, request, controller.signal, undefined, callerKeyed)
			received = response
			if (!accept(response.status)) {
				throw await errorFromResponse(
					response,
					`HTTP ${response.status}: StatusCode: non 2xx status code (${response.status} ${describe})`,
					ERROR_BODY_TIMEOUT_MS,
					controller.signal,
					request.errorBodyBytes,
				)
			}
			const data = await read(response, { signal: controller.signal })
			const headers = headerRecord(response.headers)
			return {
				data,
				response,
				status: response.status,
				headers,
				requestId: headers["request-id"],
			}
		} catch (error) {
			if (controller.signal.aborted && controller.signal.reason === TIMEOUT) {
				if (received !== undefined && (received.status < 200 || received.status >= 300)) {
					const headers = headerRecord(received.headers)
					throw makeApiStatusError(received.status, `HTTP ${received.status}`, {
						headers,
						requestId: requestIdOf(headers),
					})
				}
				throw new APIConnectionTimeoutError({
					message: timeoutMessage(formatMillis(timeoutMs ?? 0), uncertainMethod),
				})
			}
			if (controller.signal.aborted) {
				throw abortedError()
			}
			throw isTransportFailure(error) ? error.error : asSdkError(error)
		} finally {
			clearTimeout(timer)
			release()
		}
	}

	const cancelled = linkSignals([signal, lifecycle])
	let mayBeDone = false
	try {
		for (let attemptNumber = 0; ;) {
			if (cancelled.controller.signal.aborted) {
				throw abortedError()
			}
			try {
				return await attempt()
			} catch (error) {
				const failure = asSdkError(error)
				if (
					attemptNumber >= maxRetries ||
					cancelled.controller.signal.aborted ||
					!shouldRetryError(failure, request.safety)
				) {
					throw mayBeDone ? afterUncertainAttempt(failure) : failure
				}
				mayBeDone ||= attemptMayBeDone(failure, uncertainMethod)
				const retryAfterMs =
					isAPIStatusError(failure) && failure.headers !== undefined
						? parseRetryAfterMs(Object.fromEntries(failure.headers), Date.now())
						: undefined
				const delayMs = computeRetryDelayMs(attemptNumber, retryAfterMs, randomUnit())
				attemptNumber += 1
				config.logger.info(
					`checkfu: retrying ${request.label} in ${delayMs}ms (retry ${attemptNumber} of ${maxRetries}) after ${failure._tag}`,
				)
				if (delayMs > 0) {
					await sleep(delayMs, cancelled.controller.signal)
				}
			}
		}
	} finally {
		cancelled.release()
	}
}

/**
 * Reads a whole body as text. An abort cancels the read, so a body that never ends cannot hold the
 * request past its deadline; the abort reason is thrown.
 */
export const readBodyText = async (response: Response, signal: AbortSignal): Promise<string> => {
	const body = response.body
	if (body === null) {
		return ""
	}
	const reader = body.getReader()
	const onAbort = () => void reader.cancel().catch(() => undefined)
	signal.addEventListener("abort", onAbort, { once: true })
	const decoder = new TextDecoder()
	const pace = makeReadPacer()
	let text = ""
	try {
		for (;;) {
			await pace()
			if (signal.aborted) {
				throw signal.reason
			}
			const next = await reader.read()
			if (signal.aborted) {
				throw signal.reason
			}
			if (next.done) {
				return text + decoder.decode()
			}
			text += decoder.decode(next.value, { stream: true })
		}
	} finally {
		signal.removeEventListener("abort", onAbort)
		reader.releaseLock()
	}
}

/** Reads a JSON body. An empty or malformed body is a connection error the request may retry. */
export const readJson: ResponseReader<unknown> = async (response, { signal }) => {
	if (response.status === 204 || response.status === 205) {
		return undefined
	}
	const text = await readBodyText(response, signal)
	try {
		return parseJson(text)
	} catch (error) {
		throw new APIConnectionError({
			message: `Response body is not JSON (${response.status}).`,
			cause: error,
		})
	}
}
