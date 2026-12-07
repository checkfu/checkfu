import { EffectArtifactsWithContent } from "./ArtifactContent.ts"
import * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Layer from "effect/Layer"
import type * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import { CheckfuApi } from "./Api.ts"
import { EffectFiles } from "./FileTransfer.ts"
import { EffectWebhooks } from "./Webhooks.ts"
import type { CheckfuHttpApiClient } from "./Api.ts"
import type { CheckfuConfigError, CheckfuSdkError } from "./Errors.ts"
import { EffectResources } from "./generated/Resources.ts"
import { platformHeaders } from "./Platform.ts"
import type { Op } from "./generated/Resources.ts"
import { executeRequestEffect, normalizeMaxRetries, resolveTimeout } from "./Runtime.ts"
import type {
	APIRequest,
	AnyRequestOptions,
	BodyOf,
	EffectSdkRuntime,
	QueryOf,
	RequestOptions,
	SessionEventsStreamOptions,
	WithResponse,
	WithResponseRequestOptions,
} from "./Runtime.ts"
import {
	CurrentRequestTransportMeta,
	DEFAULT_MAX_RETRIES,
	DEFAULT_TIMEOUT_MS,
	generateIdempotencyKey,
	makeAuthorizedHttpClient,
	mergeHeaderMaps,
	toHeaderMap,
	normalizeApiKey,
	normalizeApiUrl,
	resolveApiKey,
	resolveBaseUrl,
	resolveDefaultHeaders,
	resolveLogger,
	resolveWebhookSecret,
	resolveWorkspaceId,
	withWorkspaceHeader,
} from "./Transport.ts"
import type {
	ApiKeySource,
	FetchRequestOptions,
	HeaderMap,
	HeadersLike,
	LogLevel,
	Logger,
} from "./Transport.ts"

export type {
	AnyRequestOptions,
	RequestOptions,
	SessionEventsStreamOptions,
	WithResponse,
	WithResponseRequestOptions,
}

export type AgentCreateParams = BodyOf<Op<"agents.create">>
export type AgentUpdateParams = BodyOf<Op<"agents.update">>
export type EnvironmentCreateParams = BodyOf<Op<"environments.create">>
export type EnvironmentUpdateParams = BodyOf<Op<"environments.update">>
export type SessionCreateParams = BodyOf<Op<"sessions.create">>
export type SessionEventsSendParams = BodyOf<Op<"sessions.events.send">>
export type SessionEventsListParams = QueryOf<Op<"sessions.events.list">>
export type SessionEventsStreamParams = QueryOf<Op<"sessions.events.stream">>

export interface CheckfuClientConfig {
	/** The API key, or a function called before every request that returns the current key. */
	readonly apiKey: string | Redacted.Redacted<string> | (() => Promise<string>)
	readonly baseURL?: string | undefined
	readonly allowInsecureHttp?: boolean | undefined
	readonly maxRetries?: number | undefined
	readonly timeout?: Duration.Input | null | undefined
	/**
	 * Headers applied to each request. Set Idempotency-Key to null to disable automatic keys.
	 * Pass idempotencyKey in the options for an individual request.
	 */
	readonly defaultHeaders?: HeadersLike | undefined
	readonly fetchOptions?: FetchRequestOptions | undefined
	readonly logLevel?: LogLevel | undefined
	readonly logger?: Logger | undefined
	readonly autoIdempotencyKey?: boolean | undefined
	/** Signing secret `webhooks.unwrap` verifies with. Defaults to `CHECKFU_WEBHOOK_SECRET`. */
	readonly webhookSecret?: string | Redacted.Redacted<string> | undefined
	/** Target workspace ID sent as `X-Checkfu-Workspace`. Defaults to `CHECKFU_WORKSPACE` or the deployment's default workspace. */
	readonly workspace?: string | undefined
}

export interface CheckfuClientEnvConfig {
	readonly apiKey?: string | Redacted.Redacted<string> | (() => Promise<string>) | undefined
	readonly baseURL?: string | undefined
	readonly allowInsecureHttp?: boolean | undefined
	readonly maxRetries?: number | undefined
	readonly timeout?: Duration.Input | null | undefined
	/**
	 * Headers applied to each request. Set Idempotency-Key to null to disable automatic keys.
	 * Pass idempotencyKey in the options for an individual request.
	 */
	readonly defaultHeaders?: HeadersLike | undefined
	readonly fetchOptions?: FetchRequestOptions | undefined
	readonly logLevel?: LogLevel | undefined
	readonly logger?: Logger | undefined
	readonly autoIdempotencyKey?: boolean | undefined
	/** Signing secret `webhooks.unwrap` verifies with. Defaults to `CHECKFU_WEBHOOK_SECRET`. */
	readonly webhookSecret?: string | Redacted.Redacted<string> | undefined
	/** Target workspace ID sent as `X-Checkfu-Workspace`. Defaults to `CHECKFU_WORKSPACE` or the deployment's default workspace. */
	readonly workspace?: string | undefined
}

export interface CheckfuClientFetchOptions {
	readonly fetch?: typeof globalThis.fetch | undefined
}

export const INTERNAL_EFFECT_RUNTIME = Symbol.for("@checkfu/sdk/EffectSdkRuntime")

export class CheckfuSdkClient extends EffectResources {
	override readonly artifacts: EffectArtifactsWithContent
	/** Generated file methods plus hand-written `upload` and `content` (see FileTransfer.ts). */
	override readonly files: EffectFiles
	/** Generated webhook methods plus hand-written `unwrap` and `verifySignature` (see Webhooks.ts). */
	override readonly webhooks: EffectWebhooks
	readonly baseURL: string
	readonly raw: CheckfuHttpApiClient
	readonly generateIdempotencyKey: Effect.Effect<string>
	readonly [INTERNAL_EFFECT_RUNTIME]: EffectSdkRuntime
	readonly #withOptionsImpl: (
		overrides: CheckfuClientEnvConfig,
	) => Effect.Effect<CheckfuClientService, CheckfuConfigError>

	constructor(
		runtime: EffectSdkRuntime,
		withOptionsImpl: (
			overrides: CheckfuClientEnvConfig,
		) => Effect.Effect<CheckfuClientService, CheckfuConfigError>,
		webhookSecret: Option.Option<Redacted.Redacted<string>>,
	) {
		super(runtime)
		this.files = new EffectFiles(runtime)
		this.webhooks = new EffectWebhooks(runtime, webhookSecret)
		this.artifacts = new EffectArtifactsWithContent(runtime)
		this[INTERNAL_EFFECT_RUNTIME] = runtime
		this.baseURL = runtime.baseUrl
		this.raw = runtime.raw
		this.generateIdempotencyKey = runtime.generateIdempotencyKey
		this.#withOptionsImpl = withOptionsImpl
	}

	withOptions(
		overrides: CheckfuClientEnvConfig,
	): Effect.Effect<CheckfuClientService, CheckfuConfigError> {
		return this.#withOptionsImpl(overrides)
	}

	/** Call an API endpoint by method and path, with the same auth, retries, timeouts and errors as resource methods. */
	request(request: APIRequest, options?: RequestOptions): Effect.Effect<unknown, CheckfuSdkError>
	request(
		request: APIRequest,
		options: WithResponseRequestOptions,
	): Effect.Effect<WithResponse<unknown>, CheckfuSdkError>
	request(
		request: APIRequest,
		options?: AnyRequestOptions,
	): Effect.Effect<unknown, CheckfuSdkError> {
		const response = executeRequestEffect(this[INTERNAL_EFFECT_RUNTIME], request, options)
		return options?.withResponse === true ? response : Effect.map(response, (res) => res.data)
	}
}

export type CheckfuClientService = CheckfuSdkClient

class CaptureWriteRequest extends HttpApiMiddleware.Service<CaptureWriteRequest>()(
	"@checkfu/sdk/CaptureWriteRequest",
) {}

const ReplayableApi = CheckfuApi.middleware(CaptureWriteRequest)
const CaptureWriteRequestLive = HttpApiMiddleware.layerClient(
	CaptureWriteRequest,
	({ request, next }) =>
		Effect.flatMap(CurrentRequestTransportMeta, (meta) => {
			// This client middleware sees the encoded request before the other middleware runs.
			if (meta?.onReplay !== undefined) {
				const { body } = request
				if (body._tag === "Uint8Array") {
					const bytes = new Uint8Array(body.body)
					meta.onReplay(() =>
						next(HttpClientRequest.bodyUint8Array(request, bytes.slice(), body.contentType)),
					)
				} else {
					meta.onReplay(() => next(request))
				}
			}
			return next(request)
		}),
)

const buildCheckfuClient = (params: {
	readonly apiKey: ApiKeySource
	readonly baseUrl: string
	readonly allowInsecureHttp: boolean
	readonly maxRetries: number
	readonly timeout: Duration.Duration | null
	readonly defaultHeaders: HeaderMap | undefined
	readonly fetchOptions: FetchRequestOptions | undefined
	readonly logLevel: LogLevel | undefined
	readonly logger: Logger | undefined
	readonly autoIdempotencyKey: boolean
	readonly webhookSecret: Option.Option<Redacted.Redacted<string>>
	readonly workspace: string | undefined
	readonly rawHttpClient: HttpClient.HttpClient
	readonly existingRequestInit: globalThis.RequestInit | undefined
	readonly random: SecureRandom.SecureRandom["Service"]
}): Effect.Effect<CheckfuClientService, CheckfuConfigError> =>
	Effect.gen(function* () {
		const defaultHeaders = yield* Effect.fromResult(
			resolveDefaultHeaders(withWorkspaceHeader(params.defaultHeaders, params.workspace)),
		)
		const logger = yield* Effect.fromResult(resolveLogger(params.logLevel, params.logger))
		const authedHttpClient = makeAuthorizedHttpClient(params.rawHttpClient, params.apiKey, {
			defaultHeaders: mergeHeaderMaps(platformHeaders(), defaultHeaders),
			existingRequestInit: { ...params.existingRequestInit, ...params.fetchOptions },
			logger,
		})

		const raw = yield* HttpApiClient.makeWith(ReplayableApi, {
			baseUrl: params.baseUrl,
			httpClient: authedHttpClient,
		}).pipe(Effect.provide(CaptureWriteRequestLive))

		const genIdempotencyKey = generateIdempotencyKey(params.random, "sdk")

		const runtime: EffectSdkRuntime = {
			baseUrl: params.baseUrl,
			raw,
			httpClient: authedHttpClient,
			defaultHeaders,
			maxRetries: params.maxRetries,
			timeout: params.timeout,
			autoIdempotencyKey: params.autoIdempotencyKey,
			logger,
			random: params.random,
			generateIdempotencyKey: genIdempotencyKey,
		}

		const withOptions = (
			overrides: CheckfuClientEnvConfig,
		): Effect.Effect<CheckfuClientService, CheckfuConfigError> =>
			Effect.gen(function* () {
				const nextAllowInsecure = overrides.allowInsecureHttp ?? params.allowInsecureHttp
				const nextBaseUrl = yield* normalizeApiUrl(overrides.baseURL ?? params.baseUrl, {
					allowInsecureHttp: nextAllowInsecure,
					stripApiVersionSuffix: overrides.baseURL !== undefined,
				})
				const nextApiKey =
					overrides.apiKey === undefined ? params.apiKey : yield* normalizeApiKey(overrides.apiKey)
				const nextMaxRetries = yield* normalizeMaxRetries(overrides.maxRetries, params.maxRetries)
				const nextTimeout = yield* resolveTimeout(overrides.timeout, params.timeout)
				const nextWorkspace = yield* resolveWorkspaceId(overrides.workspace, params.workspace)
				const nextHeaders = mergeHeaderMaps(defaultHeaders, overrides.defaultHeaders)
				return yield* buildCheckfuClient({
					...params,
					apiKey: nextApiKey,
					baseUrl: nextBaseUrl,
					allowInsecureHttp: nextAllowInsecure,
					maxRetries: nextMaxRetries,
					timeout: nextTimeout,
					defaultHeaders: nextHeaders,
					workspace: nextWorkspace,
					fetchOptions:
						overrides.fetchOptions === undefined
							? params.fetchOptions
							: { ...params.fetchOptions, ...overrides.fetchOptions },
					logLevel: overrides.logLevel ?? params.logLevel,
					logger: overrides.logger ?? params.logger,
					autoIdempotencyKey: overrides.autoIdempotencyKey ?? params.autoIdempotencyKey,
					webhookSecret: yield* resolveWebhookSecret(overrides.webhookSecret, params.webhookSecret),
				})
			})

		return new CheckfuSdkClient(runtime, withOptions, params.webhookSecret)
	})

const makeCheckfuSdkClientInternal = (
	config: CheckfuClientEnvConfig,
	stripApiVersionSuffix: boolean,
): Effect.Effect<
	CheckfuClientService,
	CheckfuConfigError,
	HttpClient.HttpClient | SecureRandom.SecureRandom
> =>
	Effect.gen(function* () {
		const allowInsecureHttp = config.allowInsecureHttp ?? false
		const baseUrl = yield* resolveBaseUrl(config.baseURL, {
			allowInsecureHttp,
			stripApiVersionSuffix,
		})
		const apiKey = yield* resolveApiKey(config.apiKey)
		const maxRetries = yield* normalizeMaxRetries(config.maxRetries, DEFAULT_MAX_RETRIES)
		const timeout = yield* resolveTimeout(config.timeout, Duration.millis(DEFAULT_TIMEOUT_MS))
		const rawHttpClient = yield* HttpClient.HttpClient
		const existingRequestInit = Context.getOrUndefined(
			yield* Effect.context(),
			FetchHttpClient.RequestInit,
		)
		const random = yield* SecureRandom.SecureRandom

		return yield* buildCheckfuClient({
			apiKey,
			baseUrl,
			allowInsecureHttp,
			maxRetries,
			timeout,
			defaultHeaders: toHeaderMap(config.defaultHeaders),
			fetchOptions: config.fetchOptions,
			logLevel: config.logLevel,
			logger: config.logger,
			autoIdempotencyKey: config.autoIdempotencyKey ?? true,
			webhookSecret: yield* resolveWebhookSecret(config.webhookSecret),
			workspace: yield* resolveWorkspaceId(config.workspace),
			rawHttpClient,
			existingRequestInit,
			random,
		})
	})

export const makeCheckfuSdkClient = (
	config: CheckfuClientEnvConfig,
): Effect.Effect<
	CheckfuClientService,
	CheckfuConfigError,
	HttpClient.HttpClient | SecureRandom.SecureRandom
> => makeCheckfuSdkClientInternal(config, true)

const fetchTransportLayer = (
	fetchImpl?: typeof globalThis.fetch,
): Layer.Layer<HttpClient.HttpClient | SecureRandom.SecureRandom> => {
	const base = Layer.merge(FetchHttpClient.layer, SecureRandom.layerWebCrypto)
	if (fetchImpl === undefined) {
		return base
	}
	const fetch: typeof globalThis.fetch = (input, init) => {
		const request = fetchImpl(input, init)
		// A custom fetch can finish after the HTTP client has released its request.
		void request.then(
			(response) => {
				if (init?.signal?.aborted === true) {
					void response.body?.cancel().catch(() => undefined)
				}
			},
			() => undefined,
		)
		return request
	}
	return Layer.provide(base, Layer.succeed(FetchHttpClient.Fetch, fetch))
}

export const makeNormalizedCheckfuClientLayer = (
	config: CheckfuClientConfig & CheckfuClientFetchOptions & { readonly baseURL: string },
): Layer.Layer<CheckfuClient, CheckfuConfigError> =>
	Layer.effect(CheckfuClient, makeCheckfuSdkClientInternal(config, false)).pipe(
		Layer.provide(fetchTransportLayer(config.fetch)),
	)

export class CheckfuClient extends Context.Service<CheckfuClient, CheckfuClientService>()(
	"@checkfu/sdk/CheckfuClient",
) {
	static readonly layer = (
		config: CheckfuClientConfig,
	): Layer.Layer<
		CheckfuClient,
		CheckfuConfigError,
		HttpClient.HttpClient | SecureRandom.SecureRandom
	> => Layer.effect(CheckfuClient, makeCheckfuSdkClient(config))

	static readonly layerFetch = (
		config: CheckfuClientConfig & CheckfuClientFetchOptions,
	): Layer.Layer<CheckfuClient, CheckfuConfigError> =>
		CheckfuClient.layer(config).pipe(Layer.provide(fetchTransportLayer(config.fetch)))

	static readonly layerFromEnv = (
		overrides?: CheckfuClientEnvConfig,
	): Layer.Layer<
		CheckfuClient,
		CheckfuConfigError,
		HttpClient.HttpClient | SecureRandom.SecureRandom
	> => Layer.effect(CheckfuClient, makeCheckfuSdkClient(overrides ?? {}))

	static readonly layerFetchFromEnv = (
		overrides?: CheckfuClientEnvConfig & CheckfuClientFetchOptions,
	): Layer.Layer<CheckfuClient, CheckfuConfigError> =>
		CheckfuClient.layerFromEnv(overrides).pipe(Layer.provide(fetchTransportLayer(overrides?.fetch)))
}
