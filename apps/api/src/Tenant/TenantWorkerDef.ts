import * as Cloudflare from "@alchemy.run/cloudflare"
import type { TenantDO } from "./Tenant.do.ts"

/**
 * Lean standalone Worker hosting TenantDO (<400 KiB bundle closure).
 * Imports zero harness, LLM SDK, or legacy domain modules.
 */
export class TenantWorker extends Cloudflare.Worker<TenantWorker, Record<never, never>, TenantDO>()(
	"TenantWorker",
) {}
