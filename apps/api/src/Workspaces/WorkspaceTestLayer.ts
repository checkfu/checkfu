import type { ListingStore } from "@checkfu/domain/Listing"
import * as Layer from "effect/Layer"
import { makeTenantClientMemory } from "../Tenant/TenantClientMemory.ts"
import {
	TenantAuditStore,
	TenantListingStore,
	TenantUsageStore,
} from "../Tenant/TenantDataStores.ts"

export const makeWorkspacesTestSupport = (listingLayer?: Layer.Layer<ListingStore>) => {
	const tenantClient = makeTenantClientMemory()
	const listing = listingLayer ?? TenantListingStore.pipe(Layer.provide(tenantClient.layer))
	const usage = TenantUsageStore.pipe(Layer.provide(tenantClient.layer))
	const audit = TenantAuditStore.pipe(Layer.provide(tenantClient.layer))
	const layer = Layer.mergeAll(listing, tenantClient.layer, usage, audit)
	return { layer, tenantClient }
}
