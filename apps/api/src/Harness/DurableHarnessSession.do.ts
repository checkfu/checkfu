import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { makeAlternateSession } from "@checkfu/harnesses"
import { nativeStepReceiptToken } from "@checkfu/harnesses/native-protocol"
import { canonicalSessionOf } from "@checkfu/harnesses/session-protocol"
import type { ModelUsageRecorder } from "@checkfu/harnesses/usage"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { Connection } from "../Connection/Connection.do.ts"
import { allowLoopbackMcp } from "../Connection/McpDestination.ts"
import { makeProviderCredentialClient } from "../Connection/ProviderCredentialClient.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import { recordHarnessUsage } from "./HarnessUsage.ts"
import { placedStub, placement } from "../Placement.ts"
import { SessionHostWorker } from "./SessionHost.ts"
import { localDevBaseUrl, OPENROUTER_BASE_URL_ENV } from "../Pi/PiModels.ts"
import { loadEnvProviderConfig } from "../Pi/PiProviderRuntime.ts"
import { optionalSecret } from "../Secrets.ts"
import {
	CODEMODE_LOADER,
	mcpOver,
	workspaceOver,
	workspaceScriptLoader,
} from "./SessionHostPorts.ts"
import { customHarnessRegistration } from "./CustomHarnessDeployment.ts"
import { eraseObjectStorage } from "./ErasableSession.ts"
import type { ErasableHarnessSession } from "./ErasableSession.ts"
import { makeNativeTurnDiagnostics, readBoundedErrorBody } from "./NativeDiagnostics.ts"
import { G2_WORKSPACE_DIR } from "../Workspace/G2Bootstrap.ts"

export type DurableHarnessSessionShape = ErasableHarnessSession

export class DurableHarnessSession extends Cloudflare.DurableObject<
	DurableHarnessSession,
	DurableHarnessSessionShape
>()("DurableHarnessSession") {}

type AlternateSessionOptions = Parameters<typeof makeAlternateSession>[0]
type DeepSeekImagesBinding = NonNullable<AlternateSessionOptions["deepSeekImages"]>["binding"]
type SessionModelOptions = Pick<
	AlternateSessionOptions,
	"deepSeek" | "openRouter" | "custom" | "modelCredentials"
> &
	Partial<Pick<AlternateSessionOptions, "providerConfig" | "usage" | "deepSeekImages">>

const isDeepSeekImagesBinding = (value: unknown): value is DeepSeekImagesBinding =>
	typeof value === "object" &&
	value !== null &&
	"info" in value &&
	typeof value.info === "function" &&
	"input" in value &&
	typeof value.input === "function"

const extractDeepSeekImagesBinding = (workerEnv: unknown): DeepSeekImagesBinding | undefined => {
	if (typeof workerEnv !== "object" || workerEnv === null || !("IMAGES" in workerEnv)) {
		return undefined
	}
	return isDeepSeekImagesBinding(workerEnv.IMAGES) ? workerEnv.IMAGES : undefined
}

type DurableHarnessRuntime = DurableHarnessSessionShape & {
	readonly fetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest
	>
}

export const prepareDurableHarnessSession = Effect.gen(function* () {
	const state = yield* Cloudflare.DurableObjectState
	yield* Cloudflare.WorkerLoader(CODEMODE_LOADER)
	const workerEnv = yield* Cloudflare.Workers.WorkerEnvironment
	const { raw } = state
	const host = yield* Cloudflare.Workers.bindWorker(Cloudflare.Worker.ref(SessionHostWorker))
	const api = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
	const deepSeekBaseUrl = yield* localDevBaseUrl("CHECKFU_DEEPSEEK_BASE_URL")
	const openRouterBaseUrl = yield* localDevBaseUrl(OPENROUTER_BASE_URL_ENV)
	const anthropicBaseUrl = yield* localDevBaseUrl("CHECKFU_ANTHROPIC_BASE_URL")
	const configuredProviders = yield* loadEnvProviderConfig
	const allowLoopback = yield* allowLoopbackMcp
	const providerConfig: AlternateSessionOptions["providerConfig"] = {
		...configuredProviders,
		baseUrlOverrides: { ...configuredProviders.baseUrlOverrides, anthropic: anthropicBaseUrl },
	}

	const open = (
		modelOptions: (run: typeof Effect.runPromise, usage: ModelUsageRecorder) => SessionModelOptions,
	): Effect.Effect<DurableHarnessRuntime> =>
		Effect.gen(function* () {
			const run = Effect.runPromiseWith(yield* Effect.context<never>())
			const usage = recordHarnessUsage(api, run)
			const diagnostics = makeNativeTurnDiagnostics()
			const rawModelOptions = modelOptions(run, usage)
			const baseCredentials = rawModelOptions.modelCredentials
			const observedModelCredentials: SessionModelOptions["modelCredentials"] =
				baseCredentials === undefined
					? undefined
					: {
							...baseCredentials,
							fetch: (id, provider, active): typeof fetch => {
								const inner = baseCredentials.fetch(id, provider, active)
								const wrapped: typeof fetch = async (input, init) => {
									const response = await inner(input, init)
									if (!response.ok) {
										const body = await readBoundedErrorBody(response)
										const summary = diagnostics.noteUpstreamFailure(provider, response.status, body)
										void run(
											Effect.logWarning("Native harness upstream provider error", {
												conversation: raw.id.name ?? raw.id.toString(),
												operationId: diagnostics.currentOperationId(),
												provider,
												status: response.status,
												summary,
											}),
										).catch(() => undefined)
									}
									return response
								}
								return wrapped
							},
						}
			const deepSeekImages = extractDeepSeekImagesBinding(workerEnv)
			const { fetch: relayFetch, ...runtime } = yield* makeAlternateSession({
				state: raw,
				providerConfig,
				usage,
				...(deepSeekImages === undefined ? {} : { deepSeekImages: { binding: deepSeekImages } }),
				...rawModelOptions,
				...(observedModelCredentials === undefined
					? {}
					: { modelCredentials: observedModelCredentials }),
				codeModeLoader: () => workspaceScriptLoader(workerEnv),
				nativeStep: async (step, signal) => {
					const sessionId = canonicalSessionOf(raw.id.name)
					if (sessionId === undefined) {
						throw new Error("Missing session id for native harness step.")
					}
					const { [nativeStepReceiptToken]: receiptToken, ...request } = step
					try {
						const result = await run(
							host.runColocatedNativeStep(
								sessionId,
								request,
								{ turn: request.turn },
								receiptToken,
								raw.id.name,
							),
							{ signal },
						)
						if (result === null) {
							throw new Error("This turn has ended; the workspace no longer accepts its calls.")
						}
						return result
					} catch (error) {
						if (!signal.aborted) {
							const summary = diagnostics.noteStepFailure(error)
							void run(
								Effect.logWarning("Native harness step failed", {
									conversation: raw.id.name ?? raw.id.toString(),
									operationId: diagnostics.currentOperationId(),
									harness: request.harness,
									turn: request.turn,
									summary,
								}),
							).catch(() => undefined)
						}
						throw error
					}
				},
				nativeWorkspaceDir: G2_WORKSPACE_DIR,
				workspace: workspaceOver(host, run),
				createMcp: mcpOver(
					raw.storage,
					host,
					(vault, credential, signal) => run(api.credentialAccess(vault, credential), { signal }),
					run,
					allowLoopback,
					(session, turn, body, signal) =>
						run(api.sessionAutomationMcp(session, turn, body), { signal }),
				),
			})
			const annotateOutcome = <T extends Parameters<typeof diagnostics.enrichOutcome>[1]>(
				operationId: string,
				outcome: T,
			) =>
				Effect.gen(function* () {
					const enriched = diagnostics.enrichOutcome(operationId, outcome)
					if (
						enriched !== null &&
						enriched.ok === false &&
						enriched.error._tag === "TurnFailed" &&
						enriched.error.error_type === "native_harness_unavailable"
					) {
						yield* Effect.logWarning("Native harness turn failed", {
							conversation: raw.id.name ?? raw.id.toString(),
							operationId,
							message: enriched.error.message,
						})
					}
					return enriched
				})
			return {
				...runtime,
				runTurn: (request) =>
					Effect.sync(() => {
						diagnostics.beginTurn(request.operationId)
					}).pipe(
						Effect.andThen(runtime.runTurn(request)),
						Effect.flatMap((outcome) => annotateOutcome(request.operationId, outcome)),
					),
				recoverTurn: (operation, segment) =>
					runtime
						.recoverTurn(operation, segment)
						.pipe(Effect.flatMap((outcome) => annotateOutcome(operation, outcome))),
				eraseConversation: () => eraseObjectStorage(raw),
				fetch: Effect.gen(function* () {
					const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest)
					const response = yield* Effect.promise(() => relayFetch(request))
					if (response.status >= 400) {
						const pathname = new URL(request.url).pathname
						const summary = diagnostics.noteRelayFailure(request.method, pathname, response.status)
						yield* Effect.logWarning("Native harness relay returned error", {
							conversation: raw.id.name ?? raw.id.toString(),
							operationId: diagnostics.currentOperationId(),
							method: request.method,
							pathname,
							status: response.status,
							summary,
						})
					}
					return HttpServerResponse.fromWeb(response)
				}).pipe(Effect.orDie),
			}
		})

	return {
		// Alchemy also prepares these bindings while planning, before the object has an ID.
		objectName: () => raw.id.name,
		workerEnv,
		providerConfig,
		deepSeekBaseUrl,
		openRouterBaseUrl,
		open,
	}
})

export const DurableHarnessSessionLive = DurableHarnessSession.make(
	Effect.gen(function* () {
		const harness = yield* prepareDurableHarnessSession
		const connections = yield* Connection.from(Cloudflare.Worker.ref(SessionHostWorker))
		const where = yield* placement.pipe(Effect.orDie)
		const deepSeekKey = yield* Effect.orDie(optionalSecret("DEEPSEEK_API_KEY"))
		const openRouterKey = yield* Effect.orDie(optionalSecret("OPENROUTER_API_KEY"))
		return yield* Effect.succeed(
			Effect.gen(function* () {
				const custom = yield* customHarnessRegistration
				const connection = placedStub(connections, where)
				return yield* harness.open(() => ({
					deepSeek: {
						key: deepSeekKey === null ? null : Redacted.value(deepSeekKey),
						baseUrl: harness.deepSeekBaseUrl,
					},
					openRouter: {
						key: openRouterKey === null ? null : Redacted.value(openRouterKey),
						baseUrl: harness.openRouterBaseUrl,
					},
					...(custom === null
						? {}
						: { custom: { endpoint: custom.endpoint, token: Redacted.value(custom.token) } }),
					modelCredentials: makeProviderCredentialClient(() =>
						connection(PROVIDER_CREDENTIAL_REGISTRY),
					),
				}))
			}),
		)
	}),
)
