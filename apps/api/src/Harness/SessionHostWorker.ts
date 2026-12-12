import type * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import { TURN_WORKER_PROPS } from "../Compatibility.ts"
import type { ProviderCredentialAdminCalls } from "../Connection/ProviderCredentialRegistry.ts"
import { SessionHostWorker } from "./SessionHost.ts"

export const SESSION_HOST_WORKER_PROPS = {
	...TURN_WORKER_PROPS,
	main: import.meta.url,
	workersDev: false,
	observability: {
		...TURN_WORKER_PROPS.observability,
		logs: { enabled: true, invocationLogs: false },
	},
	dev: { port: 1339 },
} satisfies Cloudflare.WorkerProps

const loadRuntime = Effect.promise(() => import("./SessionHostRuntime.ts"))

export const sessionHostWorkerProps = Effect.flatMap(loadRuntime, (runtime) =>
	Effect.map(runtime.sessionHostWorkerEnvProps, (envProps) => ({
		...SESSION_HOST_WORKER_PROPS,
		...envProps,
	})),
)

export const sessionHostRoutes = (credentials?: ProviderCredentialAdminCalls) =>
	Effect.flatMap(loadRuntime, (runtime) => runtime.sessionHostRoutes(credentials))

export const sessionHostImplementation = Effect.flatMap(
	loadRuntime,
	(runtime) => runtime.sessionHostImplementation,
)

export default SessionHostWorker.make(sessionHostWorkerProps, sessionHostImplementation)
