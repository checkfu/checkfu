import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import * as Mac from "effect/crypto/Mac"
import * as Layer from "effect/Layer"
import { makeWebhookDeliveryStoreMemory } from "../../src/Webhooks/WebhookDeliveryStoreMemory.ts"
import type { MemoryWebhookDeliveryOptions } from "../../src/Webhooks/WebhookDeliveryStoreMemory.ts"
import { WebhookListingQueryLive } from "../../src/Http/Listing.ts"
import { WebhookSigningMasterKeyTest } from "../../src/Webhooks/WebhookSigning.ts"

export const makeWebhooksTestSupport = (
	listingLayer: Layer.Layer<ListingStore> = ListingStore.memory,
	options: MemoryWebhookDeliveryOptions = {},
) => {
	const webhooksLayer = Webhooks.layer(WebhooksHandlersLive.pipe(Layer.provide(listingLayer)))
	const listingQueryLayer = WebhookListingQueryLive.pipe(Layer.provide(webhooksLayer))
	const deliveries = makeWebhookDeliveryStoreMemory(options)
	const deliveriesLayer = deliveries.layer.pipe(
		Layer.provide(webhooksLayer),
		Layer.provide(WebhookSigningMasterKeyTest),
		Layer.provide(Mac.layerWebCrypto),
	)
	const layer = Layer.mergeAll(
		webhooksLayer,
		listingQueryLayer,
		deliveriesLayer,
		WebhookSigningMasterKeyTest,
		Mac.layerWebCrypto,
	)
	return { layer, webhooksLayer, listingQueryLayer, deliveriesLayer, deliveries }
}
