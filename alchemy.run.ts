import { dashboard } from "./apps/app/Website.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { ApiWorker } from "./apps/api/src/Api.ts"
import ApiWorkerLive from "./apps/api/src/ApiWorker.ts"
import { COMPATIBILITY_DATE } from "./apps/api/src/Compatibility.ts"
import { customDomains } from "./apps/api/src/CustomDomain.ts"
import RewindWorkerLive, { RewindWorker } from "./apps/api/src/Recovery/RewindWorker.ts"
import RepoWorkerLive, { RepoWorker } from "./apps/api/src/Repo/RepoWorker.ts"
import TenantWorkerLive, { TenantWorker } from "./apps/api/src/Tenant/TenantWorker.ts"
import { SessionHostWorker } from "./apps/api/src/Harness/SessionHost.ts"
import {
	PRODUCTION_STAGE,
	RETIRED_DURABLE_OBJECTS,
	keepDurableObjects,
	protectInProduction,
} from "./apps/api/src/Protection.ts"
import SessionHostWorkerLive from "./apps/api/src/Harness/SessionHostWorker.ts"
import * as Alchemy from "alchemy"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"

export const CLOUDFLARE_STATE_OBSERVABILITY = {
	enabled: true,
	logs: { enabled: true, invocationLogs: false },
} as const

export const forRetainedStage = <E, R>(check: Effect.Effect<void, E, R>) =>
	Effect.gen(function* () {
		const ctx = yield* Alchemy.AlchemyContext
		if (ctx.dev) {
			return
		}
		const stage = yield* Alchemy.Stage
		const managed = yield* Config.Boolean("CHECKFU_MANAGED_DEPLOYMENT").pipe(
			Config.withDefault(false),
			Effect.orDie,
		)
		if (stage === PRODUCTION_STAGE || stage === "live" || managed) {
			yield* check
		}
	})

export const checkfuApiWorkers = [
	SessionHostWorkerLive,
	ApiWorkerLive,
	TenantWorkerLive,
	RepoWorkerLive,
	RewindWorkerLive,
] as const

export const checkfuStack = (baseline: Effect.Effect<void> = Effect.void) =>
	Alchemy.Stack(
		"Checkfu",
		{
			providers: Cloudflare.providers(),
			state: Layer.unwrap(
				Effect.gen(function* () {
					yield* forRetainedStage(baseline)
					const ctx = yield* Alchemy.AlchemyContext
					return ctx.dev
						? Alchemy.localState()
						: Cloudflare.state({ observability: CLOUDFLARE_STATE_OBSERVABILITY })
				}),
			),
		},
		Effect.gen(function* () {
			yield* TenantWorker
			yield* RepoWorker
			yield* RewindWorker
			yield* SessionHostWorker
			const api = yield* ApiWorker
			const mcp = yield* Cloudflare.Worker("McpWorker", {
				...(yield* customDomains).mcp,
				main: import.meta.resolve("./apps/mcp/src/Worker.ts"),
				compatibility: { date: COMPATIBILITY_DATE },
				observability: { enabled: true, issues: { enabled: true } },
				env: { API: api },
				dev: { port: 1338 },
			})
			const app = yield* dashboard
			yield* forRetainedStage(keepDurableObjects(RETIRED_DURABLE_OBJECTS))
			return {
				api: api.url.as<string>(),
				mcp: mcp.url.as<string>(),
				app: app.url.as<string>(),
			}
		}).pipe(
			Effect.provide([...checkfuApiWorkers]),
			(stack) => Effect.andThen(customDomains, stack),
			protectInProduction,
		),
	)

export default checkfuStack()
