import { ListingStore } from "@checkfu/domain/Listing"
import * as Layer from "effect/Layer"
import { makeAuditStoreMemory } from "../Audit/AuditStore.ts"
import { makeTenantClientMemory } from "../Tenant/TenantClientMemory.ts"
import { makeUsageStoreMemory } from "../Usage/UsageStore.ts"

export const makeWorkspacesTestSupport = (
	listingLayer: Layer.Layer<ListingStore> = ListingStore.memory,
) => {
	const tenantClient = makeTenantClientMemory()
	const usageStore = makeUsageStoreMemory()
	const auditStore = makeAuditStoreMemory()
	const layer = Layer.mergeAll(listingLayer, tenantClient.layer, usageStore.layer, auditStore.layer)
	return { layer, tenantClient, usageStore, auditStore }
}
