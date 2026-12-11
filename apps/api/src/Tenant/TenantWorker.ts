import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { COMPATIBILITY_DATE } from "../Compatibility.ts"
import { TenantDO, TenantDOLive } from "./Tenant.do.ts"

/**
 * Lean standalone Worker hosting TenantDO (<400 KiB bundle closure).
 * Imports zero harness, LLM SDK, or legacy domain modules.
 */
export class TenantWorker extends Cloudflare.Worker<TenantWorker, Record<never, never>>()(
	"TenantWorker",
) {}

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
}).pipe(Effect.provide(TenantDOLive))

export default TenantWorker.make(TENANT_WORKER_PROPS, tenantWorkerImplementation)
