import {
	AUTOMATION_DEFAULTS_HEADER,
	automationListSupportsOptionalDefaults,
} from "./AutomationDefaults.ts"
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
	isAPIStatusError,
	isApiErrorEnvelope,
	makeApiStatusError,
} from "./Errors.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import { SINGLE_PATH_SEGMENT_MESSAGE, WORKSPACE_HEADER, WorkspaceId } from "./Schemas.ts"
import { isPathParameterValue, pathParameterMessage } from "./PathSegment.ts"

export const DEFAULT_API_URL = "http://localhost:1337"
export const DEFAULT_MAX_RETRIES = 2
export const DEFAULT_TIMEOUT_MS = 600_000
const INITIAL_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 8000
const MAX_RETRY_AFTER_MS = 60_000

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
		return Object.fromEntries(
			new Headers(headers.map(([name, value]): [string, string] => [name, value])),
		)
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

export const resolveLogger = (
	level: LogLevel | undefined,
	logger: Logger | undefined,
): Result.Result<Logger, CheckfuConfigError> => {
	const resolvedLevel = level ?? "warn"
	if (!Object.hasOwn(LOG_LEVEL_RANK, resolvedLevel)) {
		return Result.fail(
			new CheckfuConfigError({
				message: `Invalid logLevel (${String(resolvedLevel)}). Expected debug, info, warn, error or off.`,
			}),
		)
	}
	const target = logger ?? globalThis.console
	const rank = LOG_LEVEL_RANK[resolvedLevel]
	const pick = (name: Exclude<LogLevel, "off">) =>
		LOG_LEVEL_RANK[name] >= rank ? target[name].bind(target) : ignoreLog
	return Result.succeed({
		debug: pick("debug"),
		info: pick("info"),
		warn: pick("warn"),
		error: pick("error"),
	})
}

export type ReplayRequest = () => Effect.Effect<
	HttpClientResponse.HttpClientResponse,
	HttpClientError.HttpClientError
>

export interface PerRequestTransportMeta {
	readonly scope?: Scope.Scope
	readonly headers?: HeadersLike | undefined
	readonly onReplay?: ((replay: ReplayRequest) => void) | undefined
	readonly onResponse?: ((response: HttpClientResponse.HttpClientResponse) => void) | undefined
}

export const CurrentRequestTransportMeta = Context.Reference<PerRequestTransportMeta | undefined>(
	"@checkfu/sdk/CurrentRequestTransportMeta",
	{ defaultValue: () => undefined },
)

export const isRedirectStatus = (status: number): boolean =>
	status === 301 || status === 302 || status === 303 || status === 307 || status === 308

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
		const merged = new Uint8Array(totalBytes)
		let offset = 0
		for (const chunk of chunks) {
			merged.set(chunk, offset)
			offset += chunk.byteLength
		}
		const decoded = new TextDecoder().decode(merged)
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
		const firstLine = detail.split(/\r?\n/u, 1)[0] ?? detail
		return Option.some(
			makeApiStatusError(response.status, `HTTP ${response.status}: ${firstLine.slice(0, 300)}`, {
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

export interface NormalizeApiUrlOptions {
	readonly allowInsecureHttp?: boolean | undefined
	readonly stripApiVersionSuffix?: boolean | undefined
}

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
		return {
			ok: false,
			message: "Invalid API base URL. Expected an http(s) URL without credentials.",
		}
	}
	if (parsed.username.length > 0 || parsed.password.length > 0) {
		return { ok: false, message: "API base URL must not contain credentials." }
	}
	if (parsed.search.length > 0 || parsed.hash.length > 0) {
		return { ok: false, message: "API base URL must not contain query parameters or fragments." }
	}
	const protocol = parsed.protocol.toLowerCase()
	const hostname = parsed.hostname.toLowerCase()
	if (protocol === "http:") {
		if (options?.allowInsecureHttp !== true && !LOOPBACK_HOSTS.has(hostname)) {
			return {
				ok: false,
				message: `Refusing to send API credentials over insecure HTTP to non-loopback host "${parsed.hostname}". Use https:// instead.`,
			}
		}
	} else if (protocol !== "https:") {
		return { ok: false, message: `Unsupported API base URL scheme "${parsed.protocol}".` }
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

const isWorkspaceId = Schema.is(WorkspaceId)

export const normalizeWorkspaceId = (
	workspace: string | undefined,
): Result.Result<string | undefined, CheckfuConfigError> => {
	if (workspace === undefined) {
		return Result.succeed(undefined)
	}
	const trimmed = workspace.trim()
	if (trimmed.length === 0) {
		return Result.succeed(undefined)
	}
	return isWorkspaceId(trimmed)
		? Result.succeed(trimmed)
		: Result.fail(
				new CheckfuConfigError({
					message: `Invalid workspace ID (${JSON.stringify(workspace)}). ${SINGLE_PATH_SEGMENT_MESSAGE}`,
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

interface KeyOptions {
	readonly headers?: HeadersLike | undefined
	readonly idempotencyKey?: string | undefined
}

export const snapshotHeaders = (headers: HeadersLike | undefined): HeaderMap | undefined => {
	const map = toHeaderMap(headers)
	return map === undefined ? undefined : { ...map }
}

const hasRequestKey = (options: KeyOptions | undefined): boolean => {
	const header = lookupHeader(options?.headers, "idempotency-key")
	return options?.idempotencyKey !== undefined || (header !== undefined && header !== null)
}

export const forbidIdempotencyKey = (
	operation: string,
	options: KeyOptions | undefined,
	inlineOptions?: KeyOptions,
): Effect.Effect<void, CheckfuConfigError> =>
	hasRequestKey(options) || hasRequestKey(inlineOptions)
		? Effect.fail(
				new CheckfuConfigError({
					message: `${operation} takes no idempotency key; retrying it with one would not prevent a duplicate.`,
				}),
			)
		: Effect.void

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

export const resolveDefaultHeaders = (
	headers: HeadersLike | undefined,
): Result.Result<HeaderMap | undefined, CheckfuConfigError> => {
	const defaults = snapshotHeaders(headers)
	const key = lookupHeader(defaults, "idempotency-key")
	if (key !== undefined && key !== null) {
		return Result.fail(
			new CheckfuConfigError({
				message:
					"An idempotency key identifies one request. Pass idempotencyKey with each request.",
			}),
		)
	}
	return Result.succeed(defaults)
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
			return trimmed.length > 0 ? Effect.succeed(trimmed) : Effect.fail(missingKey(key))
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
				if (automationListSupportsOptionalDefaults(request.method, request.url)) {
					next = HttpClientRequest.setHeader(next, AUTOMATION_DEFAULTS_HEADER, "optional")
				}
				next = applyHeaders(next, defaultHeaders)
				next = applyHeaders(next, meta?.headers)
				return next
			}),
		),
	)
}

export const generateIdempotencyKey = (
	random: SecureRandom.SecureRandom["Service"],
	prefix = "sdk",
): Effect.Effect<string> =>
	Effect.map(random.randomBytes(12), (bytes) => `${prefix}_${Hex.encode(bytes)}`)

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
	isPathParameterValue(name, value) ? undefined : `Invalid ${label}: ${pathParameterMessage(name)}.`
