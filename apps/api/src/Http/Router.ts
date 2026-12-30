import { withSessionSocket } from "./SessionSocket.ts"
import { ExportersLive } from "./ExportersHandlers.ts"
import { GoalsLive } from "./GoalsHandlers.ts"
import { HistoryStoresLive } from "./HistoryStoresHandlers.ts"
import * as ByteSize from "effect/ByteSize"
import { CallerKeys } from "../Connection/CallerSigning.ts"
import { browserEnabled } from "../Pi/PiBrowserBindings.ts"
import {
	isObjectUpdating,
	isOverloadedRpcFailure,
	isRetryableRpcFailure,
	rpcFailureMarks,
} from "../Placement.ts"
import { isRuntimeUnreachable } from "../RuntimeCall.ts"
import { Metrics } from "../Metrics.ts"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Etag from "effect/http/Etag"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpMiddleware from "effect/http/HttpMiddleware"
import * as HttpPlatform from "effect/http/HttpPlatform"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerError from "effect/http/HttpServerError"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as References from "effect/References"
import * as Stream from "effect/Stream"
import { AgentsLive } from "./AgentsHandlers.ts"
import { ApiKeysLive } from "./ApiKeysHandlers.ts"
import { AuthenticationLive, callerRole, maySetWorkspaceModels } from "./ApiKeyAuth.ts"
import { ActivityLive } from "./ActivityHandlers.ts"
import { AuditLive } from "./AuditHandlers.ts"
import { CustodyLive } from "./CustodyHandlers.ts"
import { AutomationsLive } from "./AutomationsHandlers.ts"
import {
	CheckfuApi,
	ERROR_CODES,
	RELEASE_VERSION,
	REQUEST_ID_HEADER,
	RequestId,
	apiError,
} from "./Api.ts"
import { ArtifactsLive } from "./ArtifactsHandlers.ts"
import { BudgetsLive, UsageLive } from "./BudgetsUsageHandlers.ts"
import { DecisionsLive } from "./DecisionsHandlers.ts"
import { FilesLive } from "./FilesHandlers.ts"
import {
	InboundBindingsLive,
	InboundChannelsHandlersLive,
	InboundDeliveriesLive,
} from "./InboundHandlers.ts"
import { EnvironmentsLive } from "./EnvironmentsHandlers.ts"
import { RunnerAuthenticationLive, RunnerLive, WorkBodyLimitLive } from "./RunnerHandlers.ts"
import {
	AgentBodyLimitLive,
	FileBodyLimitLive,
	ArtifactBodyLimitLive,
	DEFAULT_RETRY_AFTER_SECONDS,
	EventBatchBodyLimitLive,
	MemoryBodyLimitLive,
	SessionBodyLimitLive,
	MAX_REQUEST_BODY_BYTES,
	RequestValidationLive,
	RetryHint,
	errorResponse,
	randomId,
	rejectionOf,
	requestPath,
} from "./HttpHelpers.ts"
import type { RetryHintState } from "./HttpHelpers.ts"
import { capabilities } from "./Capabilities.ts"
import { CatalogLive } from "./CatalogHandlers.ts"
import { ConnectPagesLive } from "./ConnectSessionsHandlers.ts"
import { ModelsLive } from "./ModelsHandlers.ts"
import { ProviderCredentialsLive } from "./ProviderCredentialsHandlers.ts"
import { OAuthClientsLive } from "./OAuthClientsHandlers.ts"
import { MemoryStoresLive } from "./MemoryStoresHandlers.ts"
import { SessionsLive } from "./SessionsHandlers.ts"
import { routeMethods, sessionTokenMethods } from "./RouteMethods.ts"
import { sessionTokenPreflight, withSessionTokenCors } from "./SessionTokenCors.ts"
import { VaultsLive } from "./VaultsHandlers.ts"
import { WebhooksLive } from "./WebhooksHandlers.ts"
import { CurrentWorkspace, WorkspaceScopeLive } from "./WorkspaceContext.ts"
import { InvitesLive, InvitePageLive, InvitationLive } from "./InvitesHandlers.ts"
import { MembersLive } from "./MembersHandlers.ts"
import { WorkspacesLive } from "./WorkspacesHandlers.ts"

export { IsSupportedAgentModel } from "./AgentsHandlers.ts"

export {
	SSE_CATCHUP_PAGE_SIZE,
	SseKeepaliveInterval,
	SseMaxConnectionDuration,
} from "./SessionsHandlers.ts"

import { ToolCallbacksLive } from "./ToolCallbacksHandlers.ts"
import { traceField } from "../ObjectLogs.ts"

/** How long a caller waits for an object to take the new release's code before it asks again. */
const OBJECT_UPDATING_RETRY_AFTER_SECONDS = 10

const HealthLive = HttpApiBuilder.group(CheckfuApi, "health", (handlers) =>
	handlers.handle("health", () =>
		Effect.map(browserEnabled, (enabled) => ({
			status: "ok" as const,
			version: RELEASE_VERSION,
			browser: enabled ? ("enabled" as const) : ("disabled" as const),
		})),
	),
)

const CallerKeysHandlersLive = HttpApiBuilder.group(CheckfuApi, "caller_keys", (handlers) =>
	handlers.handle("jwks", () =>
		Effect.gen(function* () {
			const keys = yield* (yield* CallerKeys).publicKeys()
			return { keys }
		}),
	),
)

const AuthLive = HttpApiBuilder.group(CheckfuApi, "auth", (handlers) =>
	handlers
		.handle("verify", () =>
			Effect.gen(function* () {
				const role = yield* callerRole
				return {
					type: "authentication_verified" as const,
					permissions: { workspace_default_models_write: yield* maySetWorkspaceModels },
					workspace_id: yield* CurrentWorkspace,
					...(role === undefined ? {} : { role }),
				}
			}),
		)
		.handle("capabilities", () => capabilities),
)

export const ApiTracerDisabledWhen: Layer.Layer<never> = Layer.succeed(
	HttpMiddleware.TracerDisabledWhen,
	(request) => {
		const path = requestPath(request)
		const verification = request.method === "GET" && path.startsWith("/v1/incoming/")
		return (
			path === "/health" ||
			path.startsWith("/connect/") ||
			verification ||
			/^\/v1\/(?:files|artifacts)\/[^/]+\/download$/u.test(path)
		)
	},
)

const isPublicPath = (path: string): boolean =>
	path === "/health" || path === "/openapi.json" || path === "/.well-known/jwks.json"

const withCachePolicy = (path: string, response: HttpServerResponse.HttpServerResponse) => {
	if (isPublicPath(path)) {
		return response
	}
	const existing = response.headers["cache-control"]
	if (existing !== undefined && /\bno-store\b/i.test(existing)) {
		return response
	}
	return HttpServerResponse.setHeader(
		response,
		"cache-control",
		existing === undefined || existing.length === 0 ? "no-store" : `${existing}, no-store`,
	)
}

export const ProjectHandlersLive = Layer.mergeAll(
	HealthLive,
	CallerKeysHandlersLive,
	ToolCallbacksLive,
	AuthLive,
	AgentsLive,
	ModelsLive,
	CatalogLive,
	ProviderCredentialsLive,
	OAuthClientsLive,
	InboundBindingsLive,
	InboundChannelsHandlersLive,
	InboundDeliveriesLive,
	EnvironmentsLive,
	SessionsLive,
	AutomationsLive,
	DecisionsLive,
	ArtifactsLive,
	FilesLive,
	VaultsLive,
	ConnectPagesLive,
	WebhooksLive,
	ExportersLive,
	GoalsLive,
	HistoryStoresLive,
	MemoryStoresLive,
	RunnerLive,
)

const ApiMiddlewareLive = Layer.mergeAll(
	RunnerAuthenticationLive,
	WorkBodyLimitLive,
	RequestValidationLive,
	AgentBodyLimitLive,
	FileBodyLimitLive,
	ArtifactBodyLimitLive,
	EventBatchBodyLimitLive,
	MemoryBodyLimitLive,
	SessionBodyLimitLive,
)

const ApiLive = HttpApiBuilder.layer(CheckfuApi).pipe(
	Layer.provide([
		ProjectHandlersLive,
		InvitesLive,
		InvitationLive,
		InvitePageLive,
		MembersLive,
		WorkspacesLive,
		ApiKeysLive,
		CustodyLive,
		BudgetsLive,
		UsageLive,
		AuditLive,
		ActivityLive,
	]),
	Layer.provide([
		WorkspaceScopeLive,
		AuthenticationLive.pipe(Layer.provide([Mac.layerWebCrypto, Digest.layerWebCrypto])),
	]),
)

export const makeApiHandlerFor = Effect.fnUntraced(function* <A, E, R>(
	routes: Layer.Layer<A, E, R>,
) {
	const random = yield* SecureRandom.SecureRandom
	const metrics = yield* Metrics
	const revision = yield* Config.option(Config.String("CHECKFU_DEPLOY_SOURCE_REVISION")).pipe(
		Effect.orDie,
	)
	const buildLogAnnotations = yield* References.CurrentLogAnnotations
	const api = routes.pipe(
		Layer.provide(ApiMiddlewareLive),
		Layer.provide(HttpPlatform.layer),
		Layer.provide([Etag.layerWeak, FileSystem.layerNoop({}), Path.layer]),
	)
	const buildApp = HttpRouter.toHttpEffect(api).pipe(
		Effect.provideService(HttpRouter.RouterConfig, { maxParamLength: Number.MAX_SAFE_INTEGER }),
	)
	const app = yield* Effect.updateContext(
		buildApp,
		(context: Context.Context<Effect.Services<typeof buildApp>>) =>
			Context.omit(References.CurrentLogAnnotations)(context),
	)

	const fetch = Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest
		const path = requestPath(request)
		const requestId = RequestId.make(yield* randomId(random, "req"))
		const callerLogAnnotations = yield* References.CurrentLogAnnotations
		const requestLogAnnotations = {
			...buildLogAnnotations,
			...callerLogAnnotations,
			request_id: requestId,
			...(yield* traceField),
		}
		yield* Effect.annotateCurrentSpan({ "request.id": requestId })
		const tokenMethods = request.headers.origin === undefined ? [] : sessionTokenMethods(path)
		if (
			request.method === "OPTIONS" &&
			tokenMethods.length > 0 &&
			request.headers["access-control-request-method"] !== undefined
		) {
			return sessionTokenPreflight(tokenMethods)
		}
		const retryHint: RetryHintState = {}
		return yield* app.pipe(
			Effect.flatMap((response) => {
				if (response.status === 401 && response.headers["www-authenticate"] === undefined) {
					return Effect.succeed(
						HttpServerResponse.setHeader(response, "www-authenticate", "Bearer"),
					)
				}
				if (
					response.status === 415 &&
					!(response.headers["content-type"] ?? "").includes("application/json")
				) {
					return errorResponse(
						apiError(
							415,
							`Unsupported Content-Type "${request.headers["content-type"] ?? ""}". Expected application/json.`,
							requestId,
						),
					)
				}
				return Effect.succeed(response)
			}),
			Effect.provideService(RetryHint, retryHint),
			Effect.provideService(
				HttpIncomingMessage.MaxBodySize,
				ByteSize.bytes(MAX_REQUEST_BODY_BYTES),
			),
			Effect.scoped,
			Effect.catchCause((cause) => {
				const error = Cause.squash(cause)
				const reason = HttpServerError.isHttpServerError(error) ? error.reason : undefined
				if (reason?._tag === "RouteNotFound") {
					const methods = routeMethods(path)
					const hint = methods.length === 0 ? "" : ` This path takes ${methods.join(", ")}.`
					return errorResponse(
						apiError(404, `Route ${request.method} ${path} not found.${hint}`, requestId, {
							code: ERROR_CODES.routeNotFound,
						}),
					)
				}
				if (reason?._tag === "RequestParseError") {
					return errorResponse(
						reason.reason === "BodyTooLarge"
							? apiError(
									413,
									// The cause names the limit of the route that was called.
									reason.cause instanceof Error
										? `${reason.cause.message}.`
										: "Request body is too large.",
									requestId,
								)
							: apiError(400, "Request body must be valid JSON.", requestId),
					)
				}
				if (isRuntimeUnreachable(error)) {
					retryHint.retry ??= true
					return errorResponse(
						apiError(503, "The agent runtime could not be reached. Retry shortly.", requestId),
					)
				}
				if (isObjectUpdating(error)) {
					retryHint.retry ??= true
					retryHint.after = OBJECT_UPDATING_RETRY_AFTER_SECONDS
					return errorResponse(
						apiError(503, "The service is updating to a new release. Retry shortly.", requestId),
					)
				}
				const marks = rpcFailureMarks(error)
				const logged = marks === undefined ? {} : { platform_marks: marks }
				// A write that was lost may have been made, so only a read is safe to send again. A sign-in
				// returns with a GET that can be used once.
				if (
					(request.method === "GET" || request.method === "HEAD") &&
					!path.startsWith("/connect/callback/")
				) {
					const overloaded = isOverloadedRpcFailure(error)
					if (overloaded || isRetryableRpcFailure(error)) {
						retryHint.retry = retryHint.retry !== false && !overloaded
						return Effect.andThen(
							Effect.logWarning("Read lost its object", cause).pipe(Effect.annotateLogs(logged)),
							errorResponse(
								apiError(
									503,
									overloaded
										? "The service is overloaded. Try again later."
										: "The service lost this read. Retry shortly.",
									requestId,
								),
							),
						)
					}
				}
				return Effect.andThen(
					Effect.logError("Unhandled API failure", cause).pipe(Effect.annotateLogs(logged)),
					errorResponse(apiError(500, "Internal server error.", requestId)),
				)
			}),
			Effect.map((response) => {
				const withRequestId = HttpServerResponse.setHeader(
					(response.status === 503 && retryHint.retry !== undefined) ||
						((response.status === 429 || response.status >= 500) && retryHint.retry === false)
						? HttpServerResponse.setHeader(
								withCachePolicy(path, response),
								"x-should-retry",
								String(retryHint.retry),
							)
						: withCachePolicy(path, response),
					REQUEST_ID_HEADER,
					requestId,
				)
				const withRetryAfter =
					response.status === 429 ||
					(response.status === 503 && retryHint.retry && retryHint.after !== undefined)
						? HttpServerResponse.setHeader(
								withRequestId,
								"retry-after",
								String(retryHint.after ?? DEFAULT_RETRY_AFTER_SECONDS),
							)
						: withRequestId
				const withHeaders =
					(path === "/v1/auth/verify" || path === "/health") &&
					response.status === 200 &&
					Option.isSome(revision)
						? HttpServerResponse.setHeader(
								withRetryAfter,
								"checkfu-release-revision",
								revision.value,
							)
						: withRetryAfter
				return withHeaders.body._tag === "Stream"
					? HttpServerResponse.setBody(
							withHeaders,
							HttpBody.stream(
								Stream.updateService(
									withHeaders.body.stream,
									References.CurrentLogAnnotations,
									(annotations) => ({
										...buildLogAnnotations,
										...callerLogAnnotations,
										...annotations,
										request_id: requestId,
									}),
								),
								withHeaders.body.contentType,
								withHeaders.body.contentLength,
							),
						)
					: withHeaders
			}),
			Effect.map((response) =>
				tokenMethods.includes(request.method) ? withSessionTokenCors(response) : response,
			),
			Effect.tap((response) =>
				Option.match(rejectionOf(response), {
					onNone: () => Effect.void,
					onSome: metrics.commandRejected,
				}),
			),
			Effect.annotateLogs(requestLogAnnotations),
		)
	})

	return { fetch: withSessionSocket(fetch) }
})

export const makeApiHandler = makeApiHandlerFor(ApiLive)
