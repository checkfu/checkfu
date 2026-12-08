import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { makeAlternateSession } from "@checkfu/harnesses"
import { makeNativeContainer } from "@checkfu/harnesses/native-container"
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
import { NativeHarnessMachine } from "./Native/NativeContainer.ts"
import { dispatchNativeStep } from "../Workspace/ColocatedNativeStep.ts"
import { G2_WORKSPACE_DIR } from "../Workspace/G2Bootstrap.ts"

export type DurableHarnessSessionShape = ErasableHarnessSession

export class DurableHarnessSession extends Cloudflare.DurableObject<
	DurableHarnessSession,
	DurableHarnessSessionShape
>()("DurableHarnessSession") {}

type AlternateSessionOptions = Parameters<typeof makeAlternateSession>[0]
type SessionModelOptions = Pick<
	AlternateSessionOptions,
	"deepSeek" | "openRouter" | "custom" | "modelCredentials"
> &
	Partial<Pick<AlternateSessionOptions, "providerConfig" | "usage">>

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
	const machine = yield* NativeHarnessMachine
	const host = yield* Cloudflare.Workers.bindWorker(Cloudflare.Worker.ref(SessionHostWorker))
	const api = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
	const deepSeekBaseUrl = yield* localDevBaseUrl("CHECKFU_DEEPSEEK_BASE_URL")
	const openRouterBaseUrl = yield* localDevBaseUrl(OPENROUTER_BASE_URL_ENV)
	const anthropicBaseUrl = yield* localDevBaseUrl("CHECKFU_ANTHROPIC_BASE_URL")
	const configuredProviders = yield* loadEnvProviderConfig
	const allowLoopback = yield* allowLoopbackMcp
	const g1NativeTools = yield* Config.Boolean("CHECKFU_G1_NATIVE_TOOLS").pipe(
		Config.withDefault(false),
		Effect.orDie,
	)
	const g2NativeHarnesses = yield* Config.Boolean("CHECKFU_G2_NATIVE_HARNESSES").pipe(
		Config.withDefault(false),
		Effect.orDie,
	)
	const providerConfig: AlternateSessionOptions["providerConfig"] = {
		...configuredProviders,
		baseUrlOverrides: { ...configuredProviders.baseUrlOverrides, anthropic: anthropicBaseUrl },
	}

	const open = (
		modelOptions: (run: typeof Effect.runPromise, usage: ModelUsageRecorder) => SessionModelOptions,
	): Effect.Effect<DurableHarnessRuntime, never, RuntimeContext> =>
		Effect.gen(function* () {
			const run = Effect.runPromiseWith(yield* Effect.context<never>())
			const runNative = Effect.runPromiseWith(yield* Effect.context<RuntimeContext>())
			const native = yield* makeNativeContainer(state, machine)
			const usage = recordHarnessUsage(api, run)
			const { fetch, ...runtime } = yield* makeAlternateSession({
				state: raw,
				providerConfig,
				usage,
				...modelOptions(run, usage),
				codeModeLoader: () => workspaceScriptLoader(workerEnv),
				nativeStep: (step, signal) =>
					dispatchNativeStep({
						g2NativeHarnesses,
						step,
						runColocated: async (dispatched) => {
							const sessionId = canonicalSessionOf(raw.id.name)
							if (sessionId === undefined) {
								throw new Error("Missing session id for colocated native harness step.")
							}
							const { [nativeStepReceiptToken]: receiptToken, ...request } = dispatched
							const result = await run(
								host.runColocatedNativeStep(
									sessionId,
									request,
									{ turn: request.turn },
									receiptToken,
								),
								{ signal },
							)
							if (result === null) {
								throw new Error("This turn has ended; the workspace no longer accepts its calls.")
							}
							return result
						},
						runLegacy: (dispatched) => runNative(native.step(dispatched), { signal }),
					}),
				...(g2NativeHarnesses
					? { g2Native: { enabled: true, workspaceDir: G2_WORKSPACE_DIR } }
					: {}),
				workspace: workspaceOver(host, run, { native: g1NativeTools }),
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
			return {
				...runtime,
				eraseConversation: () => eraseObjectStorage(raw),
				fetch: Effect.gen(function* () {
					const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest)
					return HttpServerResponse.fromWeb(yield* Effect.promise(() => fetch(request)))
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
