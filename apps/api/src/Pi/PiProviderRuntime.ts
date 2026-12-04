import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { configuredCustomProviders } from "./PiCatalog.ts"
import { staticPiProviderRuntime } from "@checkfu/cloudflare-harnesses/provider-runtime"
import type { PiProviderRuntimeService } from "@checkfu/cloudflare-harnesses/provider-runtime"
import {
	extractAiBinding,
	loadProviderApiKeys,
	providerBaseUrls,
	toProviderRuntimeConfig,
} from "./PiModels.ts"

export { staticPiProviderRuntime } from "@checkfu/cloudflare-harnesses/provider-runtime"
export type {
	PiProviderRuntimeService,
	PiSessionProviders,
} from "@checkfu/cloudflare-harnesses/provider-runtime"

export class PiProviderRuntime extends Context.Service<
	PiProviderRuntime,
	PiProviderRuntimeService
>()("@checkfu/api/PiProviderRuntime") {}

/**
 * Loads provider credentials, custom provider definitions, and local-dev loopback
 * base URL overrides from the Worker environment, capturing the corresponding
 * Alchemy secret and config bindings during plan time.
 */
export const loadEnvProviderConfig = Effect.gen(function* () {
	const workerEnv = yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment)
	const customProviders = yield* configuredCustomProviders
	const apiKeys = yield* loadProviderApiKeys(customProviders)
	const baseUrls = yield* providerBaseUrls
	return toProviderRuntimeConfig(apiKeys, baseUrls, {
		aiBinding: extractAiBinding(Option.getOrUndefined(workerEnv)),
		customProviders,
	})
})

export const loadEnvPiProviderRuntime = Effect.map(loadEnvProviderConfig, staticPiProviderRuntime)

export const EnvPiProviderRuntimeLive = Layer.effect(PiProviderRuntime, loadEnvPiProviderRuntime)
