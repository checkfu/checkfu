import { fileURLToPath } from "node:url"
import type * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ApiWorker } from "./Api.ts"
import { runsFromSource, TURN_WORKER_PROPS } from "./Compatibility.ts"

const apiPublicDir = runsFromSource(import.meta.url) ? "../public" : "../../public"

export const API_WORKER_PROPS = {
	...TURN_WORKER_PROPS,
	// Callback verification tokens arrive in the URL. Platform invocation logs include the full URL.
	observability: {
		...TURN_WORKER_PROPS.observability,
		logs: { enabled: true, invocationLogs: false },
	},
	main: import.meta.url,
	assets: fileURLToPath(new URL(apiPublicDir, import.meta.url)),
	dev: { port: 1337 },
} satisfies Cloudflare.WorkerProps

const loadRuntime = Effect.promise(() => import("./ApiWorkerRuntime.ts"))

export const apiWorkerProps = Effect.flatMap(loadRuntime, (runtime) =>
	Effect.map(runtime.apiWorkerEnvProps, (envProps) => ({
		...API_WORKER_PROPS,
		...envProps,
	})),
)

export const ApiWorkerLive = Layer.unwrap(
	Effect.map(loadRuntime, (runtime) => runtime.ApiWorkerLive),
)

export const apiWorkerImplementation = Effect.flatMap(
	loadRuntime,
	(runtime) => runtime.apiWorkerImplementation,
)

export default ApiWorker.make(apiWorkerProps, apiWorkerImplementation)
