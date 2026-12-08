import { fileURLToPath } from "node:url"
import type * as Cloudflare from "@alchemy.run/cloudflare"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { ApiWorker } from "./Api.ts"
import { TURN_WORKER_PROPS } from "./Compatibility.ts"
import { customDomains } from "./CustomDomain.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "./Incoming/Inbound.ts"
import { apiCustomHarnessEnv } from "./Harness/CustomHarnessDeployment.ts"
import { optionalSecret } from "./Secrets.ts"

const apiPublicDir = import.meta.url.endsWith(".ts") ? "../public" : "../../public"

export const API_WORKER_PROPS = {
	...TURN_WORKER_PROPS,
	// Callback verification tokens arrive in the URL. Platform invocation logs include the full URL.
	observability: {
		...TURN_WORKER_PROPS.observability,
		logs: { enabled: true, invocationLogs: false },
	},
	main: import.meta.url,
	assets: fileURLToPath(new URL(apiPublicDir, import.meta.url)),
} satisfies Cloudflare.WorkerProps

export const apiWorkerProps = Effect.gen(function* () {
	const { api } = yield* customDomains
	const revision = yield* Config.option(Config.String("CHECKFU_DEPLOY_SOURCE_REVISION"))
	const { apiWorkerConfiguredProvidersEnv, apiWorkerCustomProvidersProps } = yield* Effect.promise(
		() => import("./Pi/PiCatalog.ts"),
	)
	const customCatalogProps = yield* apiWorkerCustomProvidersProps
	const { apiWorkerWebhookEgressProps } = yield* Effect.promise(
		() => import("./Webhooks/WebhookEgressConfig.ts"),
	)
	const webhookEgressProps = yield* apiWorkerWebhookEgressProps
	const { SYSTEM_ONE_KEY_ENV } = yield* Effect.promise(() => import("./Judgment/SystemOne.ts"))
	const systemOneKey = yield* optionalSecret(SYSTEM_ONE_KEY_ENV)
	const mergedEnv = {
		...(typeof api.domain === "string"
			? { [INBOUND_REGISTRATION_ORIGIN_ENV]: "https://" + api.domain }
			: {}),
		...(Option.isSome(revision) ? { CHECKFU_DEPLOY_SOURCE_REVISION: revision.value } : {}),
		...(yield* apiCustomHarnessEnv),
		...customCatalogProps.env,
		...(yield* apiWorkerConfiguredProvidersEnv),
		...webhookEgressProps.env,
		...(systemOneKey === null ? {} : { [SYSTEM_ONE_KEY_ENV]: systemOneKey }),
	}
	return {
		...API_WORKER_PROPS,
		...api,
		...(Object.keys(mergedEnv).length === 0 ? {} : { env: mergedEnv }),
	}
})

const loadRuntime = Effect.promise(() => import("./ApiWorkerRuntime.ts"))

export const ApiWorkerLive = Layer.unwrap(
	Effect.map(loadRuntime, (runtime) => runtime.ApiWorkerLive),
)

export const apiWorkerImplementation = Effect.flatMap(
	loadRuntime,
	(runtime) => runtime.apiWorkerImplementation,
)

export default ApiWorker.make(apiWorkerProps, apiWorkerImplementation)
