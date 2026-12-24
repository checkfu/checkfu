import { FileObjects, ArtifactObjects, bindBytePurge } from "../Files/ByteObjects.ts"
import { MetricWriterLive } from "../MetricWriter.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { API_WORKER_ID, COMPATIBILITY_DATE, LEAN_CODE_UPDATE_STRATEGY } from "../Compatibility.ts"
import { PlacedObjectHost } from "../PlacedDurableObjects.ts"
import { turnTelemetryWorkerEnv } from "../Sqlite/TurnTelemetry.ts"
import { TenantDO, TenantDOLive, TenantBytePurge } from "./Tenant.do.ts"
import { TenantWorker } from "./TenantWorkerDef.ts"

export { TenantWorker }

/** Deployment properties for the lean `TenantWorker` hosting `TenantDO`. */
export const TENANT_WORKER_PROPS = {
	main: import.meta.url,
	build: { output: { comments: { legal: true, annotation: false } } },
	workersDev: false,
	compatibility: {
		date: COMPATIBILITY_DATE,
		flags: ["global_fetch_strictly_public"],
	},
	codeUpdateStrategy: LEAN_CODE_UPDATE_STRATEGY,
	observability: { enabled: true, issues: { enabled: true } },
	dev: { port: 1341 },
} satisfies Cloudflare.WorkerProps

const BytePurgeLive = Layer.effect(
	TenantBytePurge,
	Effect.gen(function* () {
		const api = yield* Cloudflare.Worker.ref(API_WORKER_ID)
		return yield* bindBytePurge(
			yield* FileObjects.from(api.workerName),
			yield* ArtifactObjects.from(api.workerName),
		)
	}),
)

/** Worker runtime implementation binding `TenantDO` and exposing a health check response. */
export const tenantWorkerImplementation = Effect.gen(function* () {
	yield* TenantDO
	return {
		fetch: Effect.succeed(HttpServerResponse.text("ok")),
	}
}).pipe(
	Effect.provide(
		TenantDOLive.pipe(Layer.provide([PlacedObjectHost, MetricWriterLive, BytePurgeLive])),
	),
)

/** Default Cloudflare Worker entrypoint exporting `TenantWorker` and `TenantDO`. */
export default TenantWorker.make(
	Effect.map(turnTelemetryWorkerEnv, (telemetryEnv) => ({
		...TENANT_WORKER_PROPS,
		...(Object.keys(telemetryEnv).length === 0 ? {} : { env: telemetryEnv }),
	})),
	tenantWorkerImplementation,
)
