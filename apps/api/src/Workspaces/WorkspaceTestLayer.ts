import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { Workspaces, WorkspacesHandlersLive } from "@checkfu/domain/Workspaces.model"
import * as Layer from "effect/Layer"
import { WorkspaceListingQueryLive } from "../Http/Listing.ts"

export const makeWorkspacesTestSupport = (
	listingLayer: Layer.Layer<ListingStore> = ListingStore.memory,
) => {
	const workspacesLayer = Workspaces.layer(WorkspacesHandlersLive.pipe(Layer.provide(listingLayer)))
	const listingQueryLayer = WorkspaceListingQueryLive.pipe(Layer.provide(workspacesLayer))
	const layer = Layer.mergeAll(workspacesLayer, listingQueryLayer)
	return { layer, workspacesLayer, listingQueryLayer }
}
