import * as Cloudflare from "@alchemy.run/cloudflare"
import type { TenantObjectShape } from "./Tenant.do.ts"

/** Durable Object binding for tenant metadata, resources, vaults, budgets, API keys, and audit trails. */
export class TenantDO extends Cloudflare.DurableObject<TenantDO, TenantObjectShape>()("TenantDO") {}

/** Hosts TenantDO apart from the API, without the code that runs sessions or calls models. */
export class TenantWorker extends Cloudflare.Worker<TenantWorker, Record<never, never>, TenantDO>()(
	"TenantWorker",
) {}
