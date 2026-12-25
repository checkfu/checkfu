import * as Cloudflare from "@alchemy.run/cloudflare"
import type { TenantObjectShape } from "./Tenant.do.ts"

/** Durable Object binding for tenant metadata, resources, vaults, budgets, API keys, and audit trails. */
export class TenantDO extends Cloudflare.DurableObject<TenantDO, TenantObjectShape>()("TenantDO") {}

/**
 * Lean standalone Worker hosting TenantDO (<400 KiB bundle closure).
 * Imports zero harness, LLM SDK, or legacy domain modules.
 */
export class TenantWorker extends Cloudflare.Worker<TenantWorker, Record<never, never>, TenantDO>()(
	"TenantWorker",
) {}
