import { ApiKeys, ApiKeysHandlersLive } from "@checkfu/domain/ApiKeys.model"
import { Audit, AuditHandlersLive } from "@checkfu/domain/Audit.model"
import { Budgets, BudgetsHandlersLive } from "@checkfu/domain/Budgets.model"
import { Erasure, ErasureHandlersLive } from "@checkfu/domain/Erasure.model"
import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { SiteAccess, SiteAccessHandlersLive } from "@checkfu/domain/SiteAccess.model"
import { Workspaces, WorkspacesHandlersLive } from "@checkfu/domain/Workspaces.model"
import * as Layer from "effect/Layer"
import { makeAuditStoreMemory } from "../Audit/AuditStore.ts"
import {
	ApiKeyListingQueryLive,
	BudgetListingQueryLive,
	ErasureJobListingQueryLive,
	WorkspaceListingQueryLive,
} from "../Http/Listing.ts"
import { makeUsageStoreMemory } from "../Usage/UsageStore.ts"

export const makeWorkspacesTestSupport = (
	listingLayer: Layer.Layer<ListingStore> = ListingStore.memory,
) => {
	const workspacesLayer = Workspaces.layer(WorkspacesHandlersLive.pipe(Layer.provide(listingLayer)))
	const listingQueryLayer = WorkspaceListingQueryLive.pipe(Layer.provide(workspacesLayer))
	const apiKeysLayer = ApiKeys.layer(ApiKeysHandlersLive.pipe(Layer.provide(listingLayer)))
	const siteAccessLayer = SiteAccess.layer(SiteAccessHandlersLive)
	const budgetsLayer = Budgets.layer(BudgetsHandlersLive.pipe(Layer.provide(listingLayer)))
	const auditLayer = Audit.layer(AuditHandlersLive)
	const erasureLayer = Erasure.layer(ErasureHandlersLive.pipe(Layer.provide(listingLayer)))
	const usageStore = makeUsageStoreMemory()
	const auditStore = makeAuditStoreMemory()
	const layer = Layer.mergeAll(
		listingLayer,
		workspacesLayer,
		listingQueryLayer,
		apiKeysLayer,
		ApiKeyListingQueryLive.pipe(Layer.provide(apiKeysLayer)),
		siteAccessLayer,
		budgetsLayer,
		BudgetListingQueryLive.pipe(Layer.provide(budgetsLayer)),
		auditLayer,
		erasureLayer,
		ErasureJobListingQueryLive.pipe(Layer.provide(erasureLayer)),
		usageStore.layer,
		auditStore.layer,
	)
	return { layer, workspacesLayer, listingQueryLayer, usageStore, auditStore }
}
