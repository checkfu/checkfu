import type * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Duration from "effect/Duration"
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

export type SessionHostOptions<E = never, R = never> = {
	readonly providers: "environment" | "workspace-only"
	readonly machineIdle?: Duration.Input | Effect.Effect<Duration.Input, E, R>
} & (
	| { readonly main: string; readonly source?: never }
	| { readonly source: NonNullable<Cloudflare.WorkerProps["source"]>; readonly main?: never }
)

/** Pass both parts to SessionHostWorker.make in the deployment's Worker entry. */
export const makeSessionHost = <E = never, R = never>(options: SessionHostOptions<E, R>) => ({
	props: Effect.gen(function* () {
		const runtime = yield* loadRuntime
		const { main: _main, ...defaults } = SESSION_HOST_WORKER_PROPS
		const idle = Effect.isEffect(options.machineIdle)
			? yield* options.machineIdle
			: options.machineIdle
		return {
			...defaults,
			...(options.source === undefined ? { main: options.main } : { source: options.source }),
			...(yield* runtime.makeSessionHostEnvProps(options.providers, idle)),
		}
	}),
	implementation: Effect.flatMap(loadRuntime, (runtime) =>
		runtime.makeSessionHostImplementation(options.providers),
	),
})

export const sessionHostRoutes = (credentials?: ProviderCredentialAdminCalls) =>
	Effect.flatMap(loadRuntime, (runtime) => runtime.sessionHostRoutes(credentials))

export const { props: sessionHostWorkerProps, implementation: sessionHostImplementation } =
	makeSessionHost({ main: import.meta.url, providers: "environment" })

export default SessionHostWorker.make(sessionHostWorkerProps, sessionHostImplementation)
