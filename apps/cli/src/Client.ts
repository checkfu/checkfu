import { makeCheckfuHttpApiClientWith } from "@checkfu/sdk/Api"
import type {
	CheckfuHttpApiClient,
	SessionEvent,
	SessionStreamEvent as SessionStreamPayload,
} from "@checkfu/sdk/Api"
import { decodeApiErrorEnvelope, isAPIStatusError, isApiErrorEnvelope } from "@checkfu/sdk/Errors"
import type { CheckfuSdkError } from "@checkfu/sdk/Errors"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import {
	streamApiSse as sdkStreamApiSse,
	streamSessionEvents as sdkStreamSessionEvents,
} from "@checkfu/sdk/Sse"
import { SseFollow } from "@checkfu/sdk/SseFollow"
import type {
	ApiSseStreamConfig,
	StreamSessionEventsOptions,
	StreamSessionEventsParams,
	UnknownSessionEvent,
} from "@checkfu/sdk/Sse"
import {
	DEFAULT_API_URL,
	DEFAULT_TIMEOUT_MS,
	generateIdempotencyKey as sdkGenerateIdempotencyKey,
	makeAuthorizedHttpClient,
	normalizeApiUrl as sdkNormalizeApiUrl,
	readBoundedResponseText,
	resolveWorkspaceId,
	withWorkspaceHeader,
} from "@checkfu/sdk/Transport"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import {
	NOT_FOUND_EXIT_CODE,
	NoAnswer,
	aboutServer,
	configError,
	failure,
	formatApiErrorEnvelope,
	formatClientError,
	httpFailure,
	interrupted,
	isWrite,
	networkFailure,
} from "./Errors.ts"
import type { CliFailure } from "./Errors.ts"
import { COMMAND, LOGIN_COMMAND } from "./Invocation.ts"
import type { SavedConnection } from "./SavedConnection.ts"
import { UnansweredWrites } from "./Signals.ts"
import { writeStderrLine } from "./TerminalOutput.ts"

export { DEFAULT_API_URL }
export type { SessionEvent as SessionStreamEvent, UnknownSessionEvent }

const VERIFY_MAX_BODY_BYTES = 16 * 1024
const SHORT_BODY_TIMEOUT_MS = 2000

export const normalizeApiUrl = (raw: string): Effect.Effect<string, CliFailure> =>
	sdkNormalizeApiUrl(raw).pipe(Effect.mapError((err) => configError(err.message)))

const savedApiUrl = (saved: SavedConnection): Effect.Effect<string, CliFailure> =>
	sdkNormalizeApiUrl(saved.url, { stripApiVersionSuffix: false }).pipe(
		Effect.mapError((err) => configError(err.message)),
		Effect.flatMap((normalized) =>
			normalized === saved.url
				? Effect.succeed(saved.url)
				: Effect.fail(
						configError(
							`The saved deployment URL is not in the form it is saved in. Run \`${LOGIN_COMMAND}\` to save it again.`,
						),
					),
		),
	)

const optionalConfigString = (name: string): Effect.Effect<Option.Option<string>, CliFailure> =>
	Config.option(Config.String(name)).pipe(
		Effect.mapBoth({
			onSuccess: Option.filter((value) => value.trim().length > 0),
			onFailure: (err) => configError(`Failed to read ${name}: ${err.message}`),
		}),
	)

export const explicitBaseUrl = (
	baseUrlFlag: Option.Option<string>,
): Effect.Effect<Option.Option<string>, CliFailure> =>
	Option.isSome(baseUrlFlag)
		? Effect.succeed(baseUrlFlag)
		: optionalConfigString("CHECKFU_BASE_URL")

type LoadSaved<R> = Effect.Effect<Option.Option<SavedConnection>, CliFailure, R>

type AddressSource = "flag" | "env" | "saved" | "default"

const resolveAddress = <R = never>(
	baseUrlFlag: Option.Option<string>,
	loadSaved: LoadSaved<R>,
): Effect.Effect<{ readonly url: string; readonly from: AddressSource }, CliFailure, R> =>
	Effect.gen(function* () {
		const explicit = yield* explicitBaseUrl(baseUrlFlag)
		if (Option.isSome(explicit)) {
			return {
				url: yield* normalizeApiUrl(explicit.value),
				from: Option.isSome(baseUrlFlag) ? "flag" : "env",
			}
		}
		const saved = yield* loadSaved
		return Option.isSome(saved)
			? { url: yield* savedApiUrl(saved.value), from: "saved" }
			: { url: DEFAULT_API_URL, from: "default" }
	})

export const resolveBaseUrl = <R = never>(
	baseUrlFlag: Option.Option<string>,
	loadSaved: LoadSaved<R> = Effect.succeedNone,
): Effect.Effect<string, CliFailure, R> =>
	resolveAddress(baseUrlFlag, loadSaved).pipe(Effect.map(({ url }) => url))

interface ServerInUse {
	readonly url: string
	readonly from: AddressSource
	readonly keyFrom: "env" | "saved"
}

/** The server this command's client talks to, for the line under an error it causes. */
export const ServerInUse = Context.Reference<Ref.Ref<Option.Option<ServerInUse>>>(
	"@checkfu/cli/ServerInUse",
	{ defaultValue: () => Ref.makeUnsafe(Option.none()) },
)

const ADDRESS_SOURCE: Record<AddressSource, string> = {
	flag: "from --base-url",
	env: "from CHECKFU_BASE_URL",
	saved: "the saved server",
	default: "the default address, because no server is set",
}

/** Which server a failure is about, where its address or key came from, and what to run next. */
export const serverHint = (
	failure: CliFailure,
	{ url, from, keyFrom }: ServerInUse,
): string | undefined => {
	const said = `The server is ${url} (${ADDRESS_SOURCE[from]}).`
	switch (failure.server) {
		case undefined:
			return undefined
		case "address_of_write":
			return said
		case "address":
			return `${said} ${
				from === "flag" || from === "env"
					? "Correct the address and run the command again."
					: `Run \`${LOGIN_COMMAND}\` to use another one.`
			}`
		case "refused_key":
			return `${said} ${
				keyFrom === "env"
					? "It refused the key in CHECKFU_API_KEY. Export a key of that server."
					: `It refused the saved key. Run \`${COMMAND} --base-url ${url} login\` to save a new one.`
			}`
	}
}

const MISSING_API_KEY = `Missing CHECKFU_API_KEY. Run \`${COMMAND} deploy\` or \`${LOGIN_COMMAND}\` to save one, or export CHECKFU_API_KEY.`

export const resolveApiKey = <R = never>(
	baseUrl: string,
	loadSaved: LoadSaved<R> = Effect.succeedNone,
): Effect.Effect<Redacted.Redacted<string>, CliFailure, R> =>
	Effect.gen(function* () {
		const fromEnv = yield* Config.option(Config.Redacted("CHECKFU_API_KEY")).pipe(
			Effect.mapBoth({
				onFailure: (err) => configError(`Failed to read CHECKFU_API_KEY: ${err.message}`),
				onSuccess: Option.flatMap((key) =>
					Option.liftPredicate(Redacted.value(key).trim(), (trimmed) => trimmed.length > 0),
				),
			}),
		)
		if (Option.isSome(fromEnv)) {
			return Redacted.make(fromEnv.value)
		}
		const saved = yield* loadSaved
		if (Option.isNone(saved)) {
			return yield* configError(MISSING_API_KEY)
		}
		const savedUrl = yield* savedApiUrl(saved.value)
		if (savedUrl !== baseUrl) {
			return yield* configError(
				`The saved API key belongs to ${savedUrl} and is not sent to ${baseUrl}. Export CHECKFU_API_KEY for this URL, or run \`${COMMAND} --base-url ${baseUrl} login\`.`,
			)
		}
		return Redacted.make(saved.value.api_key)
	})

const VERIFY_TIMEOUT = Duration.seconds(20)
const CLOUDFLARE_WORKER_NOT_FOUND = /^\s*error code:\s*1042\s*$/i
const CLOUDFLARE_WORKER_NOT_FOUND_PHRASE = "Cloudflare error 1042 (Worker not found)"
const decodeJsonOption = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))

const isVerified = Schema.is(Schema.Struct({ type: Schema.Literal("authentication_verified") }))

export const isMissingWorkerFailure = (error: CliFailure): boolean =>
	error.exitCode === NOT_FOUND_EXIT_CODE &&
	error.message.includes(CLOUDFLARE_WORKER_NOT_FOUND_PHRASE)

const probeProtectedRoute = (baseUrl: string, apiKey: Option.Option<string>) =>
	Effect.gen(function* () {
		const http = yield* HttpClient.HttpClient
		const request = HttpClientRequest.get(`${baseUrl}/v1/auth/verify`)
		const response = yield* http.execute(
			Option.match(apiKey, {
				onNone: () => request,
				onSome: (key) => HttpClientRequest.bearerToken(request, key),
			}),
		)
		const text = yield* readBoundedResponseText(
			response,
			VERIFY_MAX_BODY_BYTES,
			SHORT_BODY_TIMEOUT_MS,
		)
		const body = Option.getOrNull(decodeJsonOption(text))
		const refusal = Option.getOrUndefined(decodeApiErrorEnvelope(body))
		return {
			status: response.status,
			error: refusal?.error,
			verified: response.status === 200 && isVerified(body),
			revision: response.headers["checkfu-release-revision"],
			workerNotFound: response.status === 404 && CLOUDFLARE_WORKER_NOT_FOUND.test(text),
		}
	}).pipe(
		Effect.scoped,
		Effect.mapError((error) =>
			HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError"
				? formatClientError(error)
				: networkFailure(`${baseUrl} is not reachable: ${error.message}`),
		),
		Effect.timeoutOrElse({
			duration: VERIFY_TIMEOUT,
			orElse: () => Effect.fail(networkFailure(`${baseUrl} did not answer in time.`)),
		}),
	)

const HealthAnswer = Schema.fromJsonString(
	Schema.Struct({
		version: Schema.optionalKey(Schema.String),
		browser: Schema.optionalKey(Schema.Literals(["enabled", "disabled", "unknown"])),
	}),
)

const UNKNOWN_HEALTH = { version: "unknown", browser: "unknown" } as const

/**
 * The release a deployment reports on /health and whether its sessions get a browser, each "unknown"
 * when it does not say or cannot be reached.
 */
export const readServerHealth = (baseUrl: string) =>
	Effect.gen(function* () {
		const http = yield* HttpClient.HttpClient
		const response = yield* http.execute(HttpClientRequest.get(`${baseUrl}/health`))
		const text = yield* readBoundedResponseText(
			response,
			VERIFY_MAX_BODY_BYTES,
			SHORT_BODY_TIMEOUT_MS,
		)
		const answer = yield* Schema.decodeEffect(HealthAnswer)(text)
		return {
			version: answer.version ?? UNKNOWN_HEALTH.version,
			browser: answer.browser ?? UNKNOWN_HEALTH.browser,
		}
	}).pipe(
		Effect.scoped,
		Effect.timeout(VERIFY_TIMEOUT),
		Effect.orElseSucceed(() => UNKNOWN_HEALTH),
	)

export const isSendableApiKey = (apiKey: string): boolean => /^[!-~]+$/.test(apiKey)

export const verifyApiKey = (
	baseUrl: string,
	apiKey: string,
	revision?: string,
): Effect.Effect<void, CliFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const notCheckfu = (status: number) => {
			const message = `${baseUrl} did not answer like a Checkfu API (HTTP ${status}). Check the URL, including its path.`
			return aboutServer(
				status === 404 || (status >= 200 && status < 300)
					? configError(message)
					: httpFailure(status, message),
				"address",
			)
		}
		const anonymous = yield* probeProtectedRoute(baseUrl, Option.none())
		if (anonymous.workerNotFound) {
			return yield* aboutServer(
				httpFailure(
					404,
					`${baseUrl} returned ${CLOUDFLARE_WORKER_NOT_FOUND_PHRASE}. That deployment no longer exists in Cloudflare.`,
				),
				"address",
			)
		}
		if (anonymous.status !== 401 || anonymous.error?.type !== "authentication_error") {
			return yield* notCheckfu(anonymous.status)
		}
		const authed = yield* probeProtectedRoute(baseUrl, Option.some(apiKey))
		if (authed.verified) {
			if (revision !== undefined && authed.revision !== revision) {
				return yield* networkFailure(
					`${baseUrl} has not started serving Checkfu revision ${revision}.`,
				)
			}
			return
		}
		if (authed.error !== undefined) {
			const refusal = httpFailure(
				authed.status,
				`${baseUrl} rejected the API key (HTTP ${authed.status}): ${authed.error.message}`,
			)
			return yield* authed.status === 401 ? aboutServer(refusal, "refused_key") : refusal
		}
		return yield* authed.status >= 200 && authed.status < 300
			? notCheckfu(authed.status)
			: httpFailure(authed.status, `${baseUrl} did not verify the API key (HTTP ${authed.status}).`)
	})

export interface CheckfuClient {
	readonly baseUrl: string
	readonly api: CheckfuHttpApiClient
	readonly streamApiSse: <Event>(
		config: ApiSseStreamConfig<Event>,
	) => Stream.Stream<Event, CliFailure>
	readonly streamSessionEvents: {
		(
			sessionId: string,
			params?: StreamSessionEventsParams & { readonly event_deltas?: undefined },
			options?: StreamSessionEventsOptions,
		): Stream.Stream<SessionEvent | UnknownSessionEvent, CliFailure>
		(
			sessionId: string,
			params?: StreamSessionEventsParams,
			options?: StreamSessionEventsOptions,
		): Stream.Stream<SessionStreamPayload | UnknownSessionEvent, CliFailure>
	}
	readonly generateIdempotencyKey: Effect.Effect<string>
}

const mapSdkStreamError = (err: CheckfuSdkError): CliFailure => {
	if (isAPIStatusError(err)) {
		if (isApiErrorEnvelope(err.body)) {
			// The error's own message also says how to resume.
			return formatApiErrorEnvelope(
				{ ...err.body, error: { ...err.body.error, message: err.message } },
				err.status,
			)
		}
		return httpFailure(err.status, err.message)
	}
	if (err._tag === "CheckfuConfigError") {
		return configError(err.message)
	}
	if (err._tag === "APIUserAbortError") {
		return interrupted(err.message)
	}
	return err.retryable ? networkFailure(err.message) : failure(err.message)
}

/** Tells a person or a log that a stream reconnects, and how to go on with `command` once it gives up. */
export const followedBy =
	(command: string) =>
	<A, E, R>(events: Stream.Stream<A, E, R>): Stream.Stream<A, E, R | Stdio.Stdio> =>
		Stream.unwrap(
			Effect.map(Effect.service(Stdio.Stdio), (stdio) =>
				Stream.provideService(events, SseFollow, {
					onLost: writeStderrLine("No connection to the event stream. Trying again.").pipe(
						Effect.provideService(Stdio.Stdio, stdio),
						Effect.ignore,
					),
					resumeAdvice: (sessionId, seq) =>
						`To go on after the last event, run ${COMMAND} ${command} --session-id ${sessionId} --after ${seq}.`,
				}),
			),
		)

const streamApiSse = <Event>(config: ApiSseStreamConfig<Event>): Stream.Stream<Event, CliFailure> =>
	sdkStreamApiSse(config).pipe(Stream.mapError(mapSdkStreamError))

/** How long a request may stay without the start of an answer: as long as an attempt of the SDK. */
export const FirstAnswerLimit = Context.Reference<Duration.Duration>(
	"@checkfu/cli/FirstAnswerLimit",
	{ defaultValue: () => Duration.millis(DEFAULT_TIMEOUT_MS) },
)

const SLOWEST_UPLOAD_BYTES_PER_SECOND = 32 * 1024

/** An error answer whose body stops coming fails soon: its status already says what happened. */
const withErrorBodyLimit = (
	response: HttpClientResponse.HttpClientResponse,
): HttpClientResponse.HttpClientResponse => {
	const web = Option.getOrUndefined(HttpClientResponse.toWeb(response))
	if (response.status < 400 || web === undefined || web.body === null) {
		return response
	}
	const waited = Duration.millis(SHORT_BODY_TIMEOUT_MS)
	const body = Stream.timeoutOrElse(response.stream, {
		duration: waited,
		orElse: () => Stream.fail(new NoAnswer({ waited: Duration.format(waited) })),
	})
	return HttpClientResponse.fromWeb(
		response.request,
		new Response(Stream.toReadableStream(body), { status: web.status, headers: web.headers }),
	)
}

const withFirstAnswerLimit = (http: HttpClient.HttpClient, limit: Duration.Duration) =>
	HttpClient.transform(http, (answer, request) => {
		// No answer can start before the whole body has arrived.
		const { body } = request
		const bytes = body._tag === "Empty" ? 0 : (body.contentLength ?? 0)
		const waited = Duration.sum(limit, Duration.seconds(bytes / SLOWEST_UPLOAD_BYTES_PER_SECOND))
		return Effect.timeoutOrElse(Effect.map(answer, withErrorBodyLimit), {
			duration: waited,
			orElse: () =>
				Effect.fail(
					new HttpClientError.HttpClientError({
						reason: new HttpClientError.TransportError({
							request,
							cause: new NoAnswer({ waited: Duration.format(waited) }),
						}),
					}),
				),
		})
	})

const makeWriteWatch =
	(unanswered: Set<HttpClientRequest.HttpClientRequest>) =>
	<A, E, R>(request: HttpClientRequest.HttpClientRequest, answer: Effect.Effect<A, E, R>) =>
		isWrite(request)
			? Effect.suspend(() => {
					unanswered.add(request)
					return Effect.ensuring(
						answer,
						Effect.sync(() => unanswered.delete(request)),
					)
				})
			: answer

/**
 * Makes a write whose good answer does not decode fail with that answer, since a schema error names no
 * request. The client decodes an answer in the fiber that got it.
 */
const makeWriteAnswers = (watch: ReturnType<typeof makeWriteWatch>) => {
	const answers = new WeakMap<object, HttpClientResponse.HttpClientResponse>()
	return {
		keep: <E, R>(http: HttpClient.HttpClient.With<E, R>) =>
			HttpClient.tap(
				HttpClient.transform(http, (answer, request) => watch(request, answer)),
				(response) =>
					Effect.withFiber((fiber) => {
						answers.set(fiber, response)
						return Effect.void
					}),
			),
		name: <A, E, R>(
			decoded: Effect.Effect<A, E, R>,
		): Effect.Effect<A, E | HttpClientError.HttpClientError, R> =>
			Effect.withFiber((fiber) => {
				const response = answers.get(fiber)
				return response === undefined || !isWrite(response.request)
					? decoded
					: Effect.mapError(watch(response.request, decoded), (error) =>
							Schema.isSchemaError(error)
								? new HttpClientError.HttpClientError({
										reason: new HttpClientError.DecodeError({
											request: response.request,
											response,
											description: requestSchemaMessage(error),
										}),
									})
								: error,
						)
			}),
	}
}

export const makeCheckfuClient = <R = never>(
	baseUrlFlag: Option.Option<string>,
	loadSaved: LoadSaved<R> = Effect.succeedNone,
): Effect.Effect<
	CheckfuClient,
	CliFailure,
	HttpClient.HttpClient | SecureRandom.SecureRandom | R
> =>
	Effect.gen(function* () {
		const loadSavedOnce = yield* Effect.cached(loadSaved)
		const { url: baseUrl, from } = yield* resolveAddress(baseUrlFlag, loadSavedOnce)
		const apiKey = yield* resolveApiKey(baseUrl, loadSavedOnce)
		const keyFrom = Option.isSome(yield* optionalConfigString("CHECKFU_API_KEY")) ? "env" : "saved"
		yield* Ref.set(yield* ServerInUse, Option.some({ url: baseUrl, from, keyFrom }))
		const workspace = yield* resolveWorkspaceId(undefined).pipe(
			Effect.mapError((error) => configError(error.message)),
		)
		const rawHttpClient = withFirstAnswerLimit(
			yield* HttpClient.HttpClient,
			yield* FirstAnswerLimit,
		)
		const existingRequestInit = Context.getOrUndefined(
			yield* Effect.context(),
			FetchHttpClient.RequestInit,
		)
		const random = yield* SecureRandom.SecureRandom

		const authedHttpClient = makeAuthorizedHttpClient(rawHttpClient, apiKey, {
			defaultHeaders: withWorkspaceHeader(undefined, workspace),
			existingRequestInit,
			redirectErrorMessage: (status) =>
				`Unexpected HTTP ${status} redirect (redirects are not followed). Check --base-url.`,
		})

		const writeAnswers = makeWriteAnswers(makeWriteWatch(yield* UnansweredWrites))
		const api = yield* makeCheckfuHttpApiClientWith({
			baseUrl,
			httpClient: writeAnswers.keep(authedHttpClient),
			transformResponse: writeAnswers.name,
		})

		const generateIdempotencyKey = sdkGenerateIdempotencyKey(random, "cli")

		function streamSessionEvents(
			sessionId: string,
			params?: StreamSessionEventsParams & { readonly event_deltas?: undefined },
			options?: StreamSessionEventsOptions,
		): Stream.Stream<SessionEvent | UnknownSessionEvent, CliFailure>
		function streamSessionEvents(
			sessionId: string,
			params?: StreamSessionEventsParams,
			options?: StreamSessionEventsOptions,
		): Stream.Stream<SessionStreamPayload | UnknownSessionEvent, CliFailure>
		function streamSessionEvents(
			sessionId: string,
			params?: StreamSessionEventsParams,
			options?: StreamSessionEventsOptions,
		): Stream.Stream<SessionStreamPayload | UnknownSessionEvent, CliFailure> {
			return sdkStreamSessionEvents(api, sessionId, params, options).pipe(
				Stream.mapError(mapSdkStreamError),
			)
		}

		return {
			baseUrl,
			api,
			streamApiSse,
			streamSessionEvents,
			generateIdempotencyKey,
		}
	})
