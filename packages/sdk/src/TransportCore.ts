import {
	APIConnectionError,
	BadRequestError,
	CheckfuConfigError,
	isAPIStatusError,
	isApiErrorEnvelope,
} from "./ErrorClasses.ts"
import type { CheckfuSdkError } from "./ErrorClasses.ts"
import { MAX_WORKSPACE_ID_LENGTH } from "./Limits.ts"
import {
	SINGLE_PATH_SEGMENT_MESSAGE,
	isPathParameterValue,
	pathParameterMessage,
} from "./PathSegment.ts"

export const DEFAULT_API_URL = "http://localhost:1337"
export const DEFAULT_MAX_RETRIES = 2
export const DEFAULT_TIMEOUT_MS = 600_000
export const WORKSPACE_HEADER = "x-checkfu-workspace"
const INITIAL_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 8000
const MAX_RETRY_AFTER_MS = 60_000

/** Why a key function's answer is not an API key. It names the answer's type and never holds the answer, which may contain the key. */
export const keyFunctionAnswerError = (answer: unknown): TypeError =>
	new TypeError(
		`The apiKey function returned ${typeof answer === "string" ? "an empty string" : `a value of type ${typeof answer}`}. Return the API key as a non-empty string.`,
	)

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

export type HeaderMap = Readonly<Record<string, string | null | undefined>>

/** Request headers as a Fetch `Headers`, `[name, value]` pairs, or a record. A null record value removes a default header. */
export type HeadersLike = Headers | ReadonlyArray<readonly [string, string]> | HeaderMap

const isHeaderPairs = (headers: HeadersLike): headers is ReadonlyArray<readonly [string, string]> =>
	Array.isArray(headers)

const isFetchHeaders = (headers: HeadersLike): headers is Headers =>
	Object.prototype.toString.call(headers) === "[object Headers]"

export const toHeaderMap = (headers: HeadersLike | undefined): HeaderMap | undefined => {
	if (headers === undefined) {
		return undefined
	}
	if (isFetchHeaders(headers)) {
		return Object.fromEntries(headers)
	}
	if (isHeaderPairs(headers)) {
		const joined = new Map<string, string>()
		for (const [name, value] of headers) {
			const key = name.toLowerCase()
			const earlier = joined.get(key)
			joined.set(key, earlier === undefined ? value : `${earlier}, ${value}`)
		}
		return Object.fromEntries(joined)
	}
	return headers
}

/** The headers of a request, where a later map wins, or the configuration error that names the one the runtime refuses. It has no cause. */
export const makeHeaders = (
	...maps: ReadonlyArray<HeadersLike | undefined>
): Headers | CheckfuConfigError => {
	const headers = new Headers()
	for (const [name, value] of maps.flatMap((map) => Object.entries(toHeaderMap(map) ?? {}))) {
		let refused = "header name"
		try {
			if (value !== undefined) {
				headers.delete(name)
			}
			refused = `value for the ${name} header`
			if (typeof value === "string") {
				headers.set(name, value)
			}
		} catch {
			return new CheckfuConfigError({
				message: `Invalid ${refused}. Check it for line breaks and special characters.`,
			})
		}
	}
	return headers
}

export type FetchRequestOptions = Omit<
	globalThis.RequestInit,
	"body" | "headers" | "method" | "redirect" | "signal"
>

export type LogLevel = "debug" | "info" | "warn" | "error" | "off"

export interface Logger {
	readonly debug: (message: string, ...rest: ReadonlyArray<unknown>) => void
	readonly info: (message: string, ...rest: ReadonlyArray<unknown>) => void
	readonly warn: (message: string, ...rest: ReadonlyArray<unknown>) => void
	readonly error: (message: string, ...rest: ReadonlyArray<unknown>) => void
}

const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
	debug: 0,
	info: 1,
	warn: 2,
	error: 3,
	off: 4,
}

const ignoreLog = () => undefined

/** The logger for a level, or the configuration error for an unknown level. */
export const makeLogger = (
	level: LogLevel | undefined,
	logger: Logger | undefined,
): Logger | CheckfuConfigError => {
	const resolvedLevel = level ?? "warn"
	if (!Object.hasOwn(LOG_LEVEL_RANK, resolvedLevel)) {
		return new CheckfuConfigError({
			message: `Invalid logLevel (${String(resolvedLevel)}). Expected debug, info, warn, error or off.`,
		})
	}
	const target = logger ?? globalThis.console
	const rank = LOG_LEVEL_RANK[resolvedLevel]
	const pick = (name: Exclude<LogLevel, "off">) =>
		LOG_LEVEL_RANK[name] >= rank ? target[name].bind(target) : ignoreLog
	return {
		debug: pick("debug"),
		info: pick("info"),
		warn: pick("warn"),
		error: pick("error"),
	}
}

const errorCode = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined

// No connection was made, so the server never got the request.
const NEVER_SENT_CODES = new Set([
	"ConnectionRefused",
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"UND_ERR_CONNECT_TIMEOUT",
])

/** Said after a write whose outcome is unknown. */
export const MAY_BE_DONE = "It may have been done: look before you repeat it."

const isWrite = (method: string): boolean => method !== "GET" && method !== "HEAD"

/** Bun puts the reason's code on the error, Node on its cause, and the SDK's errors wrap either. */
const failureCode = (error: unknown): string | undefined =>
	errorCode(error) ?? (error instanceof Error ? failureCode(error.cause) : undefined)

const wasNeverSent = (error: unknown): boolean => {
	const code = failureCode(error)
	return code !== undefined && NEVER_SENT_CODES.has(code)
}

/** What to say when a request got no answer. `safeToRepeat` leaves out the warning about a write. */
export const connectionFailureMessage = (
	error: unknown,
	methodAndUrl: string,
	safeToRepeat = false,
): string => {
	const code = failureCode(error)
	const mayBeDone =
		!safeToRepeat && isWrite(methodAndUrl.split(" ", 1)[0] ?? "") && !wasNeverSent(error)
	return `The connection failed${code === undefined ? "" : ` with ${code}`} (${methodAndUrl}). Check the address and your network.${mayBeDone ? ` ${MAY_BE_DONE}` : ""}`
}

/** The line of an unexplained error body to show: the title of a web page, else its first line. */
export const errorBodyLine = (body: string): string => {
	const text = body.trim()
	const line = /^<(?:!doctype|html|head)\b/iu.test(text)
		? /<title[^>]*>([^<]+)/iu.exec(text)?.[1]?.trim() || "a web page answered instead of the API"
		: (text.split(/\r?\n/u, 1)[0] ?? text)
	return line.slice(0, 300)
}

/** What to say when a request got no answer in time. `method` is undefined when nothing was sent or repeating is safe. */
export const timeoutMessage = (duration: string, method: string | undefined): string =>
	`Request timed out after ${duration}.${method !== undefined && isWrite(method) ? ` ${MAY_BE_DONE}` : ""}`

/** Whether a failed attempt at a request may have changed something. */
export const attemptMayBeDone = (error: CheckfuSdkError, method: string | undefined): boolean => {
	if (method === undefined || !isWrite(method)) {
		return false
	}
	if (isAPIStatusError(error)) {
		return error.status === 408 || error.status >= 500
	}
	return (
		error._tag === "APIConnectionTimeoutError" ||
		(error._tag === "APIConnectionError" && !wasNeverSent(error))
	)
}

const warnMayBeDone = ({ message, cause, transient }: APIConnectionError): APIConnectionError =>
	new APIConnectionError({
		message: `${message}${message.endsWith(".") ? "" : "."} ${MAY_BE_DONE}`,
		cause,
		transient,
	})

/** The failure of a request whose earlier attempt may have been done, when its last one was never sent. */
export const afterUncertainAttempt = (error: CheckfuSdkError): CheckfuSdkError =>
	error._tag === "APIConnectionError" && wasNeverSent(error) ? warnMayBeDone(error) : error

/** The failure of a request whose good answer could not be read. `method` is undefined when repeating is safe. */
export const afterUnreadAnswer = (
	error: CheckfuSdkError,
	method: string | undefined,
): CheckfuSdkError =>
	error._tag === "APIConnectionError" && method !== undefined && isWrite(method)
		? warnMayBeDone(error)
		: error

export const isRedirectStatus = (status: number): boolean =>
	status === 301 || status === 302 || status === 303 || status === 307 || status === 308

export interface NormalizeApiUrlOptions {
	readonly allowInsecureHttp?: boolean | undefined
	readonly stripApiVersionSuffix?: boolean | undefined
}

const INVALID_BASE_URL =
	"Invalid API base URL. Start it with https://, or http:// for localhost, for example https://your-api.workers.dev."

export const parseNormalizedApiUrl = (
	raw: string,
	options?: NormalizeApiUrlOptions,
):
	| { readonly ok: true; readonly url: string }
	| { readonly ok: false; readonly message: string } => {
	const trimmed = raw.trim()
	if (trimmed.length === 0) {
		return { ok: false, message: "API base URL must not be empty." }
	}
	let parsed: URL
	try {
		parsed = new URL(trimmed)
	} catch {
		return { ok: false, message: INVALID_BASE_URL }
	}
	const protocol = parsed.protocol.toLowerCase()
	if (protocol !== "http:" && protocol !== "https:") {
		return { ok: false, message: INVALID_BASE_URL }
	}
	if (parsed.username.length > 0 || parsed.password.length > 0) {
		return { ok: false, message: "API base URL must not contain credentials." }
	}
	if (parsed.search.length > 0 || parsed.hash.length > 0) {
		return { ok: false, message: "API base URL must not contain query parameters or fragments." }
	}
	if (
		protocol === "http:" &&
		options?.allowInsecureHttp !== true &&
		!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
	) {
		return {
			ok: false,
			message: `Refusing to send API credentials over insecure HTTP to non-loopback host "${parsed.hostname}". Use https:// instead.`,
		}
	}

	let pathname = parsed.pathname.replace(/\/+$/, "")
	if (options?.stripApiVersionSuffix !== false) {
		if (pathname === "/v1") {
			pathname = ""
		} else if (pathname.endsWith("/v1")) {
			pathname = pathname.slice(0, -3)
		}
	}
	return { ok: true, url: `${parsed.origin}${pathname}` }
}

const isWorkspaceId = (value: string): boolean =>
	value.length <= MAX_WORKSPACE_ID_LENGTH && /^(?!\.\.?$)[^/\\]+$/u.test(value)

/** The trimmed workspace ID (undefined when blank), or the configuration error for an invalid one. */
export const checkWorkspaceId = (
	workspace: string | undefined,
): { readonly ok: true; readonly value: string | undefined } | CheckfuConfigError => {
	if (workspace === undefined) {
		return { ok: true, value: undefined }
	}
	const trimmed = workspace.trim()
	if (trimmed.length === 0) {
		return { ok: true, value: undefined }
	}
	return isWorkspaceId(trimmed)
		? { ok: true, value: trimmed }
		: new CheckfuConfigError({
				message: `Invalid workspace ID (${JSON.stringify(workspace)}). ${SINGLE_PATH_SEGMENT_MESSAGE}`,
			})
}

export const withWorkspaceHeader = (
	headers: HeadersLike | undefined,
	workspace: string | undefined,
): HeaderMap | undefined =>
	workspace === undefined
		? headers === undefined
			? undefined
			: mergeHeaderMaps(headers, { [WORKSPACE_HEADER]: null })
		: mergeHeaderMaps({ [WORKSPACE_HEADER]: workspace }, headers)

export const lookupHeader = (
	headers: HeadersLike | undefined,
	lowerName: string,
): string | null | undefined => {
	const map = toHeaderMap(headers)
	if (map === undefined) {
		return undefined
	}
	let found: string | null | undefined
	for (const [key, value] of Object.entries(map)) {
		if (key.toLowerCase() === lowerName && value !== undefined) {
			found = value
		}
	}
	return found
}

export interface KeyOptions {
	readonly headers?: HeadersLike | undefined
	readonly idempotencyKey?: string | undefined
}

export const snapshotHeaders = (headers: HeadersLike | undefined): HeaderMap | undefined => {
	const map = toHeaderMap(headers)
	return map === undefined ? undefined : { ...map }
}

export const hasRequestKey = (options: KeyOptions | undefined): boolean => {
	const header = lookupHeader(options?.headers, "idempotency-key")
	return options?.idempotencyKey !== undefined || (header !== undefined && header !== null)
}

/** The configuration error for an idempotency key on an operation that takes none. */
export const idempotencyKeyRefusal = (
	operation: string,
	options: KeyOptions | undefined,
	inlineOptions?: KeyOptions,
): CheckfuConfigError | undefined =>
	hasRequestKey(options) || hasRequestKey(inlineOptions)
		? new CheckfuConfigError({
				message: `${operation} takes no idempotency key; retrying it with one would not prevent a duplicate.`,
			})
		: undefined

export const mergeHeaderMaps = (
	baseHeaders: HeadersLike | undefined,
	overrideHeaders: HeadersLike | undefined,
): HeaderMap | undefined => {
	const base = toHeaderMap(baseHeaders)
	const override = toHeaderMap(overrideHeaders)
	if (base === undefined) {
		return override
	}
	if (override === undefined) {
		return base
	}
	const entries = new Map<string, readonly [string, string | null]>()
	for (const [key, value] of Object.entries(base)) {
		if (value !== undefined) {
			entries.set(key.toLowerCase(), [key, value])
		}
	}
	for (const [key, value] of Object.entries(override)) {
		if (value !== undefined) {
			entries.set(key.toLowerCase(), [key, value])
		}
	}
	return Object.fromEntries(entries.values())
}

/** A snapshot of the default headers, or the configuration error when they carry an idempotency key. */
export const checkDefaultHeaders = (
	headers: HeadersLike | undefined,
): { readonly ok: true; readonly value: HeaderMap | undefined } | CheckfuConfigError => {
	const defaults = snapshotHeaders(headers)
	const key = lookupHeader(defaults, "idempotency-key")
	if (key !== undefined && key !== null) {
		return new CheckfuConfigError({
			message: "An idempotency key identifies one request. Pass idempotencyKey with each request.",
		})
	}
	return { ok: true, value: defaults }
}

export const parseRetryAfterMs = (
	headers: Readonly<Record<string, string>> | undefined,
	nowMillis: number,
): number | undefined => {
	if (headers === undefined) {
		return undefined
	}
	const retryAfterMsRaw = headers["retry-after-ms"]?.trim()
	if (retryAfterMsRaw) {
		const parsedMs = Number(retryAfterMsRaw)
		if (Number.isFinite(parsedMs) && parsedMs >= 0) {
			return Math.min(parsedMs, MAX_RETRY_AFTER_MS)
		}
	}
	const retryAfterRaw = headers["retry-after"]
	if (retryAfterRaw === undefined) {
		return undefined
	}
	const trimmed = retryAfterRaw.trim()
	if (trimmed.length === 0) {
		return undefined
	}
	const seconds = Number(trimmed)
	if (Number.isFinite(seconds)) {
		return seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : undefined
	}
	const targetMillis = Date.parse(trimmed)
	if (Number.isFinite(targetMillis)) {
		return Math.min(Math.max(0, targetMillis - nowMillis), MAX_RETRY_AFTER_MS)
	}
	return undefined
}

/** A request refused before it is sent. */
export const invalidRequest = (message: string): BadRequestError =>
	new BadRequestError({ status: 400, errorType: "invalid_request_error", message })

export type RetrySafety = "idempotent" | "pre-commit-only"

export const shouldRetryError = (error: CheckfuSdkError, safety: RetrySafety): boolean => {
	if (
		safety === "idempotent" &&
		isAPIStatusError(error) &&
		error.status !== 416 &&
		error.headers?.get("x-should-retry")?.trim().toLowerCase() === "true"
	) {
		return true
	}
	if (
		error._tag === "APIUserAbortError" ||
		error._tag === "PaginationCursorCycleError" ||
		error._tag === "CheckfuConfigError" ||
		error._tag === "BadRequestError" ||
		error._tag === "AuthenticationError" ||
		error._tag === "PermissionDeniedError" ||
		error._tag === "NotFoundError" ||
		error._tag === "ConflictError" ||
		error._tag === "PayloadTooLargeError" ||
		error._tag === "UnsupportedMediaTypeError" ||
		error._tag === "UnprocessableEntityError"
	) {
		return false
	}
	if (isAPIStatusError(error)) {
		if (error.status === 416) {
			return false
		}
		const hasPartialOrUnconfirmed =
			(error.accepted !== undefined && error.accepted.length > 0) ||
			error.unconfirmedIndex !== undefined
		if (safety !== "idempotent" && hasPartialOrUnconfirmed) {
			return false
		}
		const shouldRetryHeader = error.headers?.get("x-should-retry")?.trim().toLowerCase()
		if (shouldRetryHeader === "false") {
			return false
		}
		if (safety !== "idempotent") {
			return error.status === 429 && isApiErrorEnvelope(error.body)
		}
		return error.status === 408 || error.status === 429 || error.status >= 500
	}
	if (error._tag === "APIConnectionTimeoutError") {
		return safety === "idempotent"
	}
	if (error._tag === "APIConnectionError") {
		return safety === "idempotent" && error.retryable
	}
	return false
}

export const computeRetryDelayMs = (
	attempt: number,
	retryAfterMs: number | undefined,
	jitterUnit: number,
): number => {
	if (retryAfterMs !== undefined) {
		return Math.max(0, retryAfterMs)
	}
	const base = Math.min(INITIAL_RETRY_DELAY_MS * 2 ** Math.min(attempt, 10), MAX_RETRY_DELAY_MS)
	const clampedUnit = Number.isFinite(jitterUnit) ? Math.min(1, Math.max(0, jitterUnit)) : 0.5
	const jitterFactor = 0.75 + clampedUnit * 0.25
	return Math.round(base * jitterFactor)
}

export const validatePathSegment = (
	value: string,
	label: string,
	name: string = label,
): string | undefined =>
	isPathParameterValue(name, value)
		? undefined
		: `Invalid ${label}: ${pathParameterMessage(name, value)}.`

const READS_BETWEEN_YIELDS = 512

/**
 * Counts body reads and lets timers run every few hundred, so a body that only ever delivers empty
 * chunks still meets its deadline: such reads settle as microtasks and never yield on their own.
 */
export const makeReadPacer = () => {
	let reads = 0
	return async (): Promise<void> => {
		reads += 1
		if (reads % READS_BETWEEN_YIELDS === 0) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 1)
			})
		}
	}
}
