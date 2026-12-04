import * as Cloudflare from "@alchemy.run/cloudflare"
import type { WorkspaceRuntimeLoader } from "@cloudflare/computer"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { makeAlternateSession } from "@checkfu/cloudflare-harnesses"
import type { HarnessSession } from "@checkfu/cloudflare-harnesses"
import { makeNativeContainer } from "@checkfu/cloudflare-harnesses/native-container"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { Connection } from "../Connection/Connection.do.ts"
import { makeProviderCredentialClient } from "../Connection/ProviderCredentialClient.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import { recordHarnessUsage } from "./HarnessUsage.ts"
import { placedStub, placement } from "../Placement.ts"
import { SessionHostWorker } from "./SessionHost.ts"
import { localDevBaseUrl, OPENROUTER_BASE_URL_ENV } from "../Pi/PiModels.ts"
import { loadEnvProviderConfig } from "../Pi/PiProviderRuntime.ts"
import { optionalSecret } from "../Secrets.ts"
import { mcpOver, workspaceOver } from "./SessionHostPorts.ts"
import { customHarnessRegistration } from "./CustomHarnessDeployment.ts"
import { NativeHarnessMachine } from "./Native/NativeContainer.ts"

const CODEMODE_LOADER = "CODEMODE_LOADER"

const isWorkspaceLoader = (value: unknown): value is WorkspaceRuntimeLoader =>
	typeof value === "object" && value !== null && "load" in value && typeof value.load === "function"

const workspaceScriptLoader = (env: unknown): WorkspaceRuntimeLoader => {
	if (typeof env === "object" && env !== null && CODEMODE_LOADER in env) {
		const binding = env[CODEMODE_LOADER]
		if (isWorkspaceLoader(binding)) {
			return binding
		}
	}
	throw new Error("The Code Mode Worker Loader is unavailable.")
}

export type DurableHarnessSessionShape = HarnessSession

export class DurableHarnessSession extends Cloudflare.DurableObject<
	DurableHarnessSession,
	DurableHarnessSessionShape
>()("DurableHarnessSession") {}

export const DurableHarnessSessionLive = DurableHarnessSession.make(
	Effect.gen(function* () {
		const state = yield* Cloudflare.DurableObjectState
		yield* Cloudflare.WorkerLoader(CODEMODE_LOADER)
		const workerEnv = yield* Cloudflare.Workers.WorkerEnvironment
		const { raw } = state
		const machine = yield* NativeHarnessMachine
		const hostWorker = Cloudflare.Worker.ref(SessionHostWorker)
		const host = yield* Cloudflare.Workers.bindWorker(hostWorker)
		const connections = yield* Connection.from(hostWorker)
		const where = yield* placement.pipe(Effect.orDie)
		const api = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
		const deepSeekKey = yield* Effect.orDie(optionalSecret("DEEPSEEK_API_KEY"))
		const deepSeekBaseUrl = yield* localDevBaseUrl("CHECKFU_DEEPSEEK_BASE_URL")
		const openRouterKey = yield* Effect.orDie(optionalSecret("OPENROUTER_API_KEY"))
		const openRouterBaseUrl = yield* localDevBaseUrl(OPENROUTER_BASE_URL_ENV)
		const anthropicBaseUrl = yield* localDevBaseUrl("CHECKFU_ANTHROPIC_BASE_URL")
		const configuredProviders = yield* loadEnvProviderConfig
		const providerConfig = {
			...configuredProviders,
			baseUrlOverrides: { ...configuredProviders.baseUrlOverrides, anthropic: anthropicBaseUrl },
		}
		return yield* Effect.succeed(
			Effect.gen(function* () {
				const custom = yield* customHarnessRegistration
				const connection = placedStub(connections, where)
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				const runNative = Effect.runPromiseWith(yield* Effect.context<RuntimeContext>())
				const native = yield* makeNativeContainer(state, machine)
				const { fetch, ...runtime } = yield* makeAlternateSession({
					state: raw,
					providerConfig,
					deepSeek: {
						key: deepSeekKey === null ? null : Redacted.value(deepSeekKey),
						baseUrl: deepSeekBaseUrl,
					},
					openRouter: {
						key: openRouterKey === null ? null : Redacted.value(openRouterKey),
						baseUrl: openRouterBaseUrl,
					},
					...(custom === null
						? {}
						: { custom: { endpoint: custom.endpoint, token: Redacted.value(custom.token) } }),
					modelCredentials: makeProviderCredentialClient(() =>
						connection(PROVIDER_CREDENTIAL_REGISTRY),
					),
					codeModeLoader: () => workspaceScriptLoader(workerEnv),
					nativeStep: (step, signal) => runNative(native.step(step), { signal }),
					workspace: workspaceOver(host, run),
					usage: recordHarnessUsage(api, run),
					createMcp: mcpOver(
						raw.storage,
						host,
						(vault, credential, signal) => run(api.credentialAccess(vault, credential), { signal }),
						run,
					),
				})
				return {
					...runtime,
					fetch: Effect.gen(function* () {
						const request = yield* HttpServerRequest.toWeb(
							yield* HttpServerRequest.HttpServerRequest,
						)
						return HttpServerResponse.fromWeb(yield* Effect.promise(() => fetch(request)))
					}).pipe(Effect.orDie),
				}
			}),
		)
	}),
)
