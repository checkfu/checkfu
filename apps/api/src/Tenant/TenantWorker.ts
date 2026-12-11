import type * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { COMPATIBILITY_DATE } from "../Compatibility.ts"
import { PlacedObjectHost } from "../PlacedDurableObjects.ts"
import { TenantDO, TenantDOLive } from "./Tenant.do.ts"
import { TenantWorker } from "./TenantWorkerDef.ts"

export { TenantWorker }

export const TENANT_WORKER_PROPS = {
	main: import.meta.url,
	workersDev: false,
	compatibility: {
		date: COMPATIBILITY_DATE,
		flags: ["global_fetch_strictly_public"],
	},
	observability: { enabled: true, issues: { enabled: true } },
} satisfies Cloudflare.WorkerProps

export const tenantWorkerImplementation = Effect.gen(function* () {
	yield* TenantDO
	return {
		fetch: Effect.succeed(HttpServerResponse.text("ok")),
	}
}).pipe(Effect.provide(TenantDOLive.pipe(Layer.provide(PlacedObjectHost))))

export default TenantWorker.make(TENANT_WORKER_PROPS, tenantWorkerImplementation)
