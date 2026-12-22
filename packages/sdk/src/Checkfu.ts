/// <reference lib="esnext.disposable" preserve="true" />
import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	APIUserAbortError,
	AuthenticationError,
	BadRequestError,
	CheckfuConfigError,
	CheckfuError,
	ConflictError,
	InternalServerError,
	NotFoundError,
	PaginationCursorCycleError,
	PayloadTooLargeError,
	PermissionDeniedError,
	RateLimitError,
	ServiceUnavailableError,
	UnexpectedStatusError,
	UnprocessableEntityError,
	UnsupportedMediaTypeError,
} from "./ErrorClasses.ts"
import { PromiseResources } from "./generated/FetchBindings.ts"
import type {
	JsonListSessionEventsResponse,
	JsonMemorySnapshot,
	JsonMemoryStoreSnapshot,
	JsonModelRequestUsage,
	JsonSessionEvent,
	JsonSessionEventPreview,
	JsonSessionStreamEvent,
	JsonSessionUsage,
	PromiseOperationTypes,
} from "./generated/FetchBindings.ts"
import { isJsonObject } from "./JsonParse.ts"
import { isBrowser, platformHeaders } from "./Platform.ts"
import { ArtifactsWithContent, Files, SessionsWithDownload, Webhooks } from "./PromiseContent.ts"
import {
	APIPromise,
	CursorPage,
	EventStream,
	EventStreamPromise,
	PagePromise,
	requestOperation,
} from "./PromiseRuntime.ts"
import type {
	APIRequest,
	ItemOf,
	PromiseRequestOptions,
	PromiseStreamOptions,
	PromiseWithResponse,
	RequestQuery,
} from "./PromiseRuntime.ts"
import { makePromiseSdkRuntime, timerDelay } from "./PromiseTransport.ts"
import type { PromiseSdkRuntime } from "./PromiseTransport.ts"
import { secret } from "./SecretValue.ts"
import { durationMillis } from "./TimeoutInput.ts"
import type { DurationInput } from "./TimeoutInput.ts"
import {
	DEFAULT_API_URL,
	DEFAULT_MAX_RETRIES,
	DEFAULT_TIMEOUT_MS,
	checkDefaultHeaders,
	checkWorkspaceId,
	makeLogger,
	mergeHeaderMaps,
	parseNormalizedApiUrl,
	withWorkspaceHeader,
} from "./TransportCore.ts"
import type {
	FetchRequestOptions,
	HeaderMap,
	HeadersLike,
	LogLevel,
	Logger,
} from "./TransportCore.ts"

export { APIPromise, CursorPage, EventStream, EventStreamPromise, PagePromise }
export type { PromiseRequestOptions, PromiseStreamOptions, PromiseWithResponse }
export type { APIRequest, RequestMethod, RequestQuery } from "./PromiseRuntime.ts"

type ResultOf<Operation extends keyof PromiseOperationTypes> =
	PromiseOperationTypes[Operation]["result"]

export type JsonAgent = ResultOf<"agents.retrieve">
export type JsonEnvironment = ResultOf<"environments.retrieve">
export type JsonSession = ResultOf<"sessions.retrieve">
export type JsonAutomation = ResultOf<"automations.retrieve">
export type JsonArtifact = ResultOf<"artifacts.retrieve">
export type JsonArtifactSummary = ItemOf<ResultOf<"artifacts.list">>
export type JsonArtifactVersion = ResultOf<"artifacts.versions.retrieve">
export type JsonMemoryStore = JsonMemoryStoreSnapshot
export type JsonMemory = JsonMemorySnapshot
export type JsonVault = ResultOf<"vaults.retrieve">
export type JsonVaultCredential = ResultOf<"vaults.credentials.retrieve">
export type JsonAutomationRun = ResultOf<"automationRuns.retrieve">
export type JsonWebhook = ResultOf<"webhooks.retrieve">
export type JsonWebhookCreated = ResultOf<"webhooks.create">
export type JsonWebhookDeleted = ResultOf<"webhooks.delete">
export type JsonWebhookDelivery = ResultOf<"webhooks.deliveries.retrieve">
export type JsonWebhookSecretRotated = ResultOf<"webhooks.rotateSecret">
export type {
	JsonListSessionEventsResponse,
	JsonModelRequestUsage,
	JsonSessionEvent,
	JsonSessionEventPreview,
	JsonSessionStreamEvent,
	JsonSessionUsage,
}
export type EventsPage = CursorPage<JsonSessionEvent>
export type EventPagePromise = PagePromise<CursorPage<JsonSessionEvent>, JsonSessionEvent>

/** Query, body and request options for a call made with `client.get`, `client.post` and the other verbs. */
export interface PromiseAPIRequestOptions extends PromiseRequestOptions {
	readonly query?: RequestQuery | undefined
	readonly body?: unknown
}

export interface CheckfuOptions {
	/** The API key, or a function called before every request that returns the current key. */
	readonly apiKey?: string | (() => Promise<string>) | undefined
	readonly baseURL?: string | undefined
	readonly allowInsecureHttp?: boolean | undefined
	readonly maxRetries?: number | undefined
	readonly timeout?: DurationInput | null | undefined
	/**
	 * Headers applied to each request. Set Idempotency-Key to null to disable automatic keys.
	 * Pass idempotencyKey in the options for an individual request.
	 */
	readonly defaultHeaders?: HeadersLike | undefined
	readonly fetch?: typeof globalThis.fetch | undefined
	readonly fetchOptions?: FetchRequestOptions | undefined
	readonly logLevel?: LogLevel | undefined
	readonly logger?: Logger | undefined
	readonly autoIdempotencyKey?: boolean | undefined
	/** Signing secret `webhooks.unwrap` verifies with. Defaults to `CHECKFU_WEBHOOK_SECRET`. */
	readonly webhookSecret?: string | undefined
	/** Target workspace ID sent as `X-Checkfu-Workspace`. Defaults to `CHECKFU_WORKSPACE` or the deployment's default workspace. */
	readonly workspace?: string | undefined
	/**
	 * Allow the client in a web page. Anyone using the page can read the API key it sends,
	 * so only set this when the key is meant to be public or the page is trusted.
	 */
	readonly dangerouslyAllowBrowser?: boolean | undefined
}

const readEnvVar = (
	name: "CHECKFU_API_KEY" | "CHECKFU_BASE_URL" | "CHECKFU_WEBHOOK_SECRET" | "CHECKFU_WORKSPACE",
): string | undefined => {
	const globals: unknown = globalThis
	const runtime = isJsonObject(globals) ? globals["process"] : undefined
	const env = isJsonObject(runtime) ? runtime["env"] : undefined
	const raw = isJsonObject(env) ? env[name] : undefined
	if (typeof raw !== "string") {
		return undefined
	}
	const trimmed = raw.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

const orThrow = <A>(result: { readonly ok: true; readonly value: A } | CheckfuConfigError): A => {
	if (result instanceof CheckfuConfigError) {
		throw result
	}
	return result.value
}

interface ResolvedCheckfuOptions {
	readonly apiKey: string | (() => Promise<string>)
	readonly baseURL: string
	readonly allowInsecureHttp: boolean
	readonly maxRetries: number
	/** Milliseconds; null waits forever. */
	readonly timeout: number | null
	readonly defaultHeaders: HeaderMap | undefined
	readonly fetch: typeof globalThis.fetch | undefined
	readonly fetchOptions: FetchRequestOptions | undefined
	readonly logLevel: LogLevel | undefined
	readonly logger: Logger | undefined
	readonly autoIdempotencyKey: boolean
	readonly webhookSecret: string | undefined
	readonly workspace: string | undefined
	readonly dangerouslyAllowBrowser: boolean
}

const preNormalizedOptions = new WeakSet<CheckfuOptions>()

const resolveConstructorOptions = (
	options: CheckfuOptions | undefined,
	stripApiVersionSuffix: boolean,
): ResolvedCheckfuOptions => {
	const dangerouslyAllowBrowser = options?.dangerouslyAllowBrowser ?? false
	if (!dangerouslyAllowBrowser && isBrowser()) {
		throw new CheckfuConfigError({
			message:
				"Checkfu refuses to run in a browser because the page would expose your API key. Call the API from your server, or pass { dangerouslyAllowBrowser: true } if the key is meant to be visible.",
		})
	}
	const allowInsecureHttp = options?.allowInsecureHttp ?? false
	const rawBaseUrl = options?.baseURL ?? readEnvVar("CHECKFU_BASE_URL") ?? DEFAULT_API_URL
	const parsedUrl = parseNormalizedApiUrl(rawBaseUrl, {
		allowInsecureHttp,
		stripApiVersionSuffix,
	})
	if (!parsedUrl.ok) {
		throw new CheckfuConfigError({ message: parsedUrl.message })
	}

	const rawApiKey = options?.apiKey ?? readEnvVar("CHECKFU_API_KEY")
	const apiKey = typeof rawApiKey === "function" ? rawApiKey : (rawApiKey?.trim() ?? "")
	if (apiKey === "") {
		throw new CheckfuConfigError({
			message:
				"Missing CHECKFU_API_KEY. Pass { apiKey } to new Checkfu(...) or export CHECKFU_API_KEY.",
		})
	}

	const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES
	if (!Number.isInteger(maxRetries) || maxRetries < 0) {
		throw new CheckfuConfigError({
			message: `Invalid maxRetries (${String(maxRetries)}). Expected a non-negative integer.`,
		})
	}

	const timeoutInput = options?.timeout
	let timeout: number | null = null
	if (timeoutInput !== null) {
		const millis = durationMillis(timeoutInput ?? DEFAULT_TIMEOUT_MS)
		if (millis === undefined) {
			throw new CheckfuConfigError({ message: "Invalid timeout duration." })
		}
		if (Number.isFinite(millis) && millis <= 0) {
			throw new CheckfuConfigError({
				message: "Timeout must be a positive duration or null.",
			})
		}
		timeout = Number.isFinite(millis) ? timerDelay(millis) : null
	}

	const workspace = orThrow(checkWorkspaceId(options?.workspace ?? readEnvVar("CHECKFU_WORKSPACE")))
	const defaultHeaders = orThrow(checkDefaultHeaders(options?.defaultHeaders))
	const logger = makeLogger(options?.logLevel, options?.logger)
	if (logger instanceof CheckfuConfigError) {
		throw logger
	}
	return {
		apiKey,
		baseURL: parsedUrl.url,
		allowInsecureHttp,
		maxRetries,
		timeout,
		defaultHeaders,
		fetch: options?.fetch,
		fetchOptions: options?.fetchOptions,
		logLevel: options?.logLevel,
		logger: options?.logger,
		autoIdempotencyKey: options?.autoIdempotencyKey ?? true,
		webhookSecret: options?.webhookSecret ?? readEnvVar("CHECKFU_WEBHOOK_SECRET"),
		workspace,
		dangerouslyAllowBrowser,
	}
}

export class Checkfu extends PromiseResources {
	static readonly CheckfuError = CheckfuError
	static readonly APIError = APIError
	static readonly BadRequestError = BadRequestError
	static readonly AuthenticationError = AuthenticationError
	static readonly PermissionDeniedError = PermissionDeniedError
	static readonly NotFoundError = NotFoundError
	static readonly ConflictError = ConflictError
	static readonly PayloadTooLargeError = PayloadTooLargeError
	static readonly UnsupportedMediaTypeError = UnsupportedMediaTypeError
	static readonly UnprocessableEntityError = UnprocessableEntityError
	static readonly RateLimitError = RateLimitError
	static readonly InternalServerError = InternalServerError
	static readonly ServiceUnavailableError = ServiceUnavailableError
	static readonly UnexpectedStatusError = UnexpectedStatusError
	static readonly APIConnectionError = APIConnectionError
	static readonly APIConnectionTimeoutError = APIConnectionTimeoutError
	static readonly APIUserAbortError = APIUserAbortError
	static readonly PaginationCursorCycleError = PaginationCursorCycleError
	static readonly CheckfuConfigError = CheckfuConfigError
	/** Wrap a secret request field (a vault credential's `auth.token`) so it never prints. See `secret`. */
	static readonly secret = secret

	override readonly artifacts: ArtifactsWithContent
	/** Generated file methods plus hand-written `upload` and `content` (see FileTransfer.ts). */
	override readonly files: Files
	/** Generated session methods plus hand-written `workspace.download` and `workspace.downloadBytes`. */
	override readonly sessions: SessionsWithDownload
	/** Generated webhook methods plus hand-written `unwrap` and `verifySignature` (see Webhooks.ts). */
	override readonly webhooks: Webhooks
	readonly baseURL: string
	readonly #config: ResolvedCheckfuOptions
	readonly #runtime: PromiseSdkRuntime
	readonly #lifecycle: AbortController

	constructor(options?: CheckfuOptions) {
		const stripApiVersionSuffix = options === undefined || !preNormalizedOptions.has(options)
		const resolved = resolveConstructorOptions(options, stripApiVersionSuffix)
		const logger = makeLogger(resolved.logLevel, resolved.logger)
		const lifecycle = new AbortController()
		const promiseRuntime = makePromiseSdkRuntime(
			{
				apiKey: resolved.apiKey,
				baseURL: resolved.baseURL,
				maxRetries: resolved.maxRetries,
				timeoutMs: resolved.timeout,
				defaultHeaders: orThrow(
					checkDefaultHeaders(withWorkspaceHeader(resolved.defaultHeaders, resolved.workspace)),
				),
				platformHeaders: platformHeaders(),
				autoIdempotencyKey: resolved.autoIdempotencyKey,
				fetch: resolved.fetch,
				fetchOptions: resolved.fetchOptions,
				logger: logger instanceof CheckfuConfigError ? globalThis.console : logger,
			},
			lifecycle.signal,
		)
		super(promiseRuntime)
		this.files = new Files(promiseRuntime)
		this.sessions = new SessionsWithDownload(promiseRuntime)
		const webhookSecret = resolved.webhookSecret?.trim() ?? ""
		this.webhooks = new Webhooks(
			promiseRuntime,
			webhookSecret.length > 0 ? webhookSecret : undefined,
		)
		this.artifacts = new ArtifactsWithContent(promiseRuntime)
		this.#config = resolved
		this.baseURL = resolved.baseURL
		this.#runtime = promiseRuntime
		this.#lifecycle = lifecycle
	}

	/** Call an API endpoint by method and path, with the same auth, retries, timeouts and errors as resource methods. */
	request(
		request: APIRequest & Omit<PromiseAPIRequestOptions, "query" | "body">,
	): APIPromise<unknown> {
		const { method, path, query, body, ...options } = request
		return requestOperation(this.#runtime, { method, path, query, body }, options)
	}

	get(path: string, options?: Omit<PromiseAPIRequestOptions, "body">): APIPromise<unknown> {
		return this.request({ ...options, method: "GET", path })
	}

	post(path: string, options?: PromiseAPIRequestOptions): APIPromise<unknown> {
		return this.request({ ...options, method: "POST", path })
	}

	put(path: string, options?: PromiseAPIRequestOptions): APIPromise<unknown> {
		return this.request({ ...options, method: "PUT", path })
	}

	patch(path: string, options?: PromiseAPIRequestOptions): APIPromise<unknown> {
		return this.request({ ...options, method: "PATCH", path })
	}

	delete(path: string, options?: PromiseAPIRequestOptions): APIPromise<unknown> {
		return this.request({ ...options, method: "DELETE", path })
	}

	withOptions(overrides: CheckfuOptions): Checkfu {
		const mergedHeaders = mergeHeaderMaps(this.#config.defaultHeaders, overrides.defaultHeaders)
		const nextOptions: CheckfuOptions = {
			apiKey: overrides.apiKey ?? this.#config.apiKey,
			baseURL: overrides.baseURL ?? this.#config.baseURL,
			allowInsecureHttp: overrides.allowInsecureHttp ?? this.#config.allowInsecureHttp,
			maxRetries: overrides.maxRetries ?? this.#config.maxRetries,
			timeout: overrides.timeout === undefined ? this.#config.timeout : overrides.timeout,
			defaultHeaders: mergedHeaders,
			fetch: overrides.fetch ?? this.#config.fetch,
			fetchOptions:
				overrides.fetchOptions === undefined
					? this.#config.fetchOptions
					: { ...this.#config.fetchOptions, ...overrides.fetchOptions },
			logLevel: overrides.logLevel ?? this.#config.logLevel,
			logger: overrides.logger ?? this.#config.logger,
			autoIdempotencyKey: overrides.autoIdempotencyKey ?? this.#config.autoIdempotencyKey,
			webhookSecret: overrides.webhookSecret ?? this.#config.webhookSecret ?? "",
			workspace: overrides.workspace === undefined ? this.#config.workspace : overrides.workspace,
			dangerouslyAllowBrowser:
				overrides.dangerouslyAllowBrowser ?? this.#config.dangerouslyAllowBrowser,
		}
		if (overrides.baseURL === undefined) {
			preNormalizedOptions.add(nextOptions)
		}
		return new Checkfu(nextOptions)
	}

	/** Aborts the client's requests and streams in flight. */
	close(): Promise<void> {
		this.#lifecycle.abort()
		return Promise.resolve()
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close()
	}
}

export default Checkfu

export { accumulateSessionEvent, type SessionMessagePreview } from "./SessionEventPreview.ts"
