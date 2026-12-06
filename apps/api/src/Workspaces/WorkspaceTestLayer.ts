import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { ApiKeys, ApiKeysHandlersLive } from "@checkfu/domain/ApiKeys.model"
import { Workspaces, WorkspacesHandlersLive } from "@checkfu/domain/Workspaces.model"
import * as Layer from "effect/Layer"
import { ApiKeyListingQueryLive, WorkspaceListingQueryLive } from "../Http/Listing.ts"

export const makeWorkspacesTestSupport = (
	listingLayer: Layer.Layer<ListingStore> = ListingStore.memory,
) => {
	const workspacesLayer = Workspaces.layer(WorkspacesHandlersLive.pipe(Layer.provide(listingLayer)))
	const listingQueryLayer = WorkspaceListingQueryLive.pipe(Layer.provide(workspacesLayer))
	const apiKeysLayer = ApiKeys.layer(ApiKeysHandlersLive.pipe(Layer.provide(listingLayer)))
	const layer = Layer.mergeAll(
		workspacesLayer,
		listingQueryLayer,
		apiKeysLayer,
		ApiKeyListingQueryLive.pipe(Layer.provide(apiKeysLayer)),
	)
	return { layer, workspacesLayer, listingQueryLayer }
}
