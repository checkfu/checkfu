import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { configuredCustomProviders } from "./PiCatalog.ts"
import { staticPiProviderRuntime } from "@checkfu/pi/provider-runtime"
import type { PiProviderRuntimeService } from "@checkfu/pi/provider-runtime"
import type { RefreshedPriceTable } from "@checkfu/pi/usage"
import {
	extractAiBinding,
	loadProviderApiKeys,
	providerBaseUrls,
	toProviderRuntimeConfig,
} from "./PiModels.ts"

export { staticPiProviderRuntime } from "@checkfu/pi/provider-runtime"
export type { PiProviderRuntimeService, PiSessionProviders } from "@checkfu/pi/provider-runtime"

/** Effect service tag providing the Pi model provider runtime inside `PiSession`. */
export class PiProviderRuntime extends Context.Service<
	PiProviderRuntime,
	PiProviderRuntimeService
>()("@checkfu/api/PiProviderRuntime") {}

/** Loads `ProviderRuntimeConfig` from Worker environment bindings and secrets. */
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

/** Loads a static `PiProviderRuntimeService` from Worker environment configuration. */
export const loadEnvPiProviderRuntime = (
	refreshedPrices?: Effect.Effect<RefreshedPriceTable | null>,
) => Effect.map(loadEnvProviderConfig, (config) => staticPiProviderRuntime(config, refreshedPrices))

/** Live layer providing `PiProviderRuntime` from Worker environment configuration. */
export const EnvPiProviderRuntimeLive = Layer.effect(PiProviderRuntime, loadEnvPiProviderRuntime())
