import { ArtifactsWithContent } from "./ArtifactContent.ts"
import { secret } from "./Secret.ts"
import { Files } from "./FileTransfer.ts"
import { Webhooks } from "./Webhooks.ts"
import type { MemorySnapshot, MemoryStoreSnapshot } from "./Schemas.ts"
import type { ModelRequestUsage, SessionUsage } from "./ModelUsageLedger.ts"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type {
	Agent,
	Artifact,
	ArtifactSummary,
	ArtifactVersion,
	Channel,
	Environment,
	ListSessionEventsResponse,
	Session,
	SessionEvent,
	SessionEventPreview,
	SessionSchedule,
	SessionStreamEvent,
	Vault,
	VaultCredential,
} from "./Api.ts"
import {
	CheckfuClient,
	INTERNAL_EFFECT_RUNTIME,
	makeNormalizedCheckfuClientLayer,
} from "./Client.ts"
import type { CheckfuClientConfig } from "./Client.ts"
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
} from "./Errors.ts"
import { PromiseResources } from "./generated/Resources.ts"
import { isBrowser } from "./Platform.ts"
import {
	APIPromise,
	CursorPage,
	EventStream,
	EventStreamPromise,
	PagePromise,
	executeUnaryPromise,
	makePromiseSdkRuntime,
} from "./PromiseRuntime.ts"
import type {
	PromiseRequestOptions,
	PromiseSdkRuntime,
	PromiseStreamOptions,
	PromiseWithResponse,
} from "./PromiseRuntime.ts"
import { executeRequestEffect, snapshotRequestOptions } from "./Runtime.ts"
import type { APIRequest, IsoDateTimes, RequestQuery } from "./Runtime.ts"
import {
	DEFAULT_API_URL,
	DEFAULT_MAX_RETRIES,
	DEFAULT_TIMEOUT_MS,
	mergeHeaderMaps,
	normalizeWorkspaceId,
	parseNormalizedApiUrl,
	resolveDefaultHeaders,
	resolveLogger,
} from "./Transport.ts"
import type { FetchRequestOptions, HeaderMap, HeadersLike, LogLevel, Logger } from "./Transport.ts"

export { APIPromise, CursorPage, EventStream, EventStreamPromise, PagePromise }
export type { IsoDateTimes, PromiseRequestOptions, PromiseStreamOptions, PromiseWithResponse }
export type { APIRequest, RequestMethod, RequestQuery } from "./Runtime.ts"

export type JsonAgent = IsoDateTimes<Agent>
export type JsonEnvironment = IsoDateTimes<Environment>
export type JsonSession = IsoDateTimes<Session>
export type JsonSessionUsage = IsoDateTimes<SessionUsage>
export type JsonModelRequestUsage = IsoDateTimes<ModelRequestUsage>
export type JsonSessionSchedule = IsoDateTimes<SessionSchedule>
export type JsonChannel = IsoDateTimes<Channel>
export type JsonArtifact = IsoDateTimes<Artifact>
export type JsonArtifactSummary = IsoDateTimes<ArtifactSummary>
export type JsonArtifactVersion = IsoDateTimes<ArtifactVersion>
export type JsonMemoryStore = IsoDateTimes<MemoryStoreSnapshot>
export type JsonMemory = IsoDateTimes<MemorySnapshot>
export type JsonVault = IsoDateTimes<Vault>
export type JsonVaultCredential = IsoDateTimes<VaultCredential>
export type JsonSessionEvent = IsoDateTimes<SessionEvent>
export type JsonSessionEventPreview = IsoDateTimes<SessionEventPreview>
export type JsonSessionStreamEvent = IsoDateTimes<SessionStreamEvent>
export type JsonListSessionEventsResponse = IsoDateTimes<ListSessionEventsResponse>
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
	readonly timeout?: Duration.Input | null | undefined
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

const CheckfuProcessEnvSchema = Schema.Struct({
	process: Schema.optional(
		Schema.Struct({
			env: Schema.optional(
				Schema.Struct({
					CHECKFU_API_KEY: Schema.optional(Schema.String),
					CHECKFU_BASE_URL: Schema.optional(Schema.String),
					CHECKFU_WEBHOOK_SECRET: Schema.optional(Schema.String),
					CHECKFU_WORKSPACE: Schema.optional(Schema.String),
				}),
			),
		}),
	),
})
const decodeCheckfuProcessEnv = Schema.decodeUnknownOption(CheckfuProcessEnvSchema)

const readEnvVar = (
	name: "CHECKFU_API_KEY" | "CHECKFU_BASE_URL" | "CHECKFU_WEBHOOK_SECRET" | "CHECKFU_WORKSPACE",
): string | undefined => {
	const decoded = decodeCheckfuProcessEnv(globalThis)
	if (Option.isNone(decoded)) {
		return undefined
	}
	const raw = decoded.value.process?.env?.[name]
	if (raw === undefined) {
		return undefined
	}
	const trimmed = raw.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

interface ResolvedCheckfuOptions {
	readonly apiKey: string | (() => Promise<string>)
	readonly baseURL: string
	readonly allowInsecureHttp: boolean
	readonly maxRetries: number
	readonly timeout: Duration.Duration | null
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
	let timeout: Duration.Duration | null = null
	if (timeoutInput !== null) {
		const parsedTimeout = Duration.fromInput(timeoutInput ?? DEFAULT_TIMEOUT_MS)
		if (Option.isNone(parsedTimeout)) {
			throw new CheckfuConfigError({ message: "Invalid timeout duration." })
		}
		const parsed = parsedTimeout.value
		const duration =
			parsed === timeoutInput
				? Duration.fromInputUnsafe(snapshotRequestOptions({ timeout: parsed })?.timeout ?? parsed)
				: parsed
		if (Duration.isFinite(duration) && Duration.toMillis(duration) <= 0) {
			throw new CheckfuConfigError({
				message: "Timeout must be a positive duration or null.",
			})
		}
		timeout = duration
	}

	const workspace = Result.getOrThrowWith(
		normalizeWorkspaceId(options?.workspace ?? readEnvVar("CHECKFU_WORKSPACE")),
		(error) => error,
	)
	const defaultHeaders = Result.getOrThrowWith(
		resolveDefaultHeaders(options?.defaultHeaders),
		(error) => error,
	)
	Result.getOrThrowWith(resolveLogger(options?.logLevel, options?.logger), (error) => error)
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
	/** Wrap a `Redacted` request field (a vault credential's `auth.token`). See `secret`. */
	static readonly secret = secret

	override readonly artifacts: ArtifactsWithContent
	/** Generated file methods plus hand-written `upload` and `content` (see FileTransfer.ts). */
	override readonly files: Files
	/** Generated webhook methods plus hand-written `unwrap` and `verifySignature` (see Webhooks.ts). */
	override readonly webhooks: Webhooks
	readonly baseURL: string
	readonly #config: ResolvedCheckfuOptions
	readonly #runtime: PromiseSdkRuntime
	readonly #dispose: () => Promise<void>

	constructor(options?: CheckfuOptions) {
		const stripApiVersionSuffix = options === undefined || !preNormalizedOptions.has(options)
		const resolved = resolveConstructorOptions(options, stripApiVersionSuffix)
		const layerConfig: CheckfuClientConfig & {
			readonly baseURL: string
			readonly fetch?: typeof globalThis.fetch | undefined
		} = {
			apiKey: resolved.apiKey,
			baseURL: resolved.baseURL,
			allowInsecureHttp: resolved.allowInsecureHttp,
			maxRetries: resolved.maxRetries,
			timeout: resolved.timeout,
			defaultHeaders: resolved.defaultHeaders,
			workspace: resolved.workspace,
			autoIdempotencyKey: resolved.autoIdempotencyKey,
			fetch: resolved.fetch,
			fetchOptions: resolved.fetchOptions,
			logLevel: resolved.logLevel,
			logger: resolved.logger,
		}
		const managed = ManagedRuntime.make(makeNormalizedCheckfuClientLayer(layerConfig))
		const promiseRuntime = makePromiseSdkRuntime(
			managed,
			Effect.map(CheckfuClient, (client) => client[INTERNAL_EFFECT_RUNTIME]),
		)
		super(promiseRuntime)
		this.files = new Files(promiseRuntime)
		const webhookSecret = resolved.webhookSecret?.trim() ?? ""
		this.webhooks = new Webhooks(
			promiseRuntime,
			webhookSecret.length > 0 ? Option.some(Redacted.make(webhookSecret)) : Option.none(),
		)
		this.artifacts = new ArtifactsWithContent(promiseRuntime)
		this.#config = resolved
		this.baseURL = resolved.baseURL
		this.#runtime = promiseRuntime
		this.#dispose = promiseRuntime.dispose
	}

	/** Call an API endpoint by method and path, with the same auth, retries, timeouts and errors as resource methods. */
	request(
		request: APIRequest & Omit<PromiseAPIRequestOptions, "query" | "body">,
	): APIPromise<unknown> {
		const { method, path, query, body, ...options } = request
		return executeUnaryPromise(this.#runtime, options, (effectRuntime, effectOpts) =>
			executeRequestEffect(effectRuntime, { method, path, query, body }, effectOpts),
		)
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

	close(): Promise<void> {
		return this.#dispose()
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close()
	}
}

export default Checkfu

export { accumulateSessionEvent, type SessionMessagePreview } from "./SessionEventPreview.ts"
