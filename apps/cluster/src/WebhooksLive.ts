import {
	WebhookDeliveryRequiresProxy,
	WebhookDeliveryStoreObjects,
} from "@checkfu/api/Webhooks/WebhookDeliverer"
import { WebhookFanoutContinuationObjects } from "@checkfu/api/Webhooks/WebhookFanout"
import { makeWebhookEventsLive } from "@checkfu/api/Webhooks/WebhookEventsLive"
import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ClusterSigningKey } from "./ClusterSigningKey.ts"
import { PostgresListing } from "./PostgresListing.ts"

const Events = Layer.unwrap(
	Effect.gen(function* () {
		const listing = yield* ListingStore
		return makeWebhookEventsLive((filter, page) =>
			Effect.provide(listing.page(filter, page), RuntimeContext.phantom),
		)
	}),
)

export const hostWebhooks = <ROut, E, RIn>(platform: Layer.Layer<ROut, E, RIn>) => {
	const Model = Webhooks.layer(WebhooksHandlersLive.pipe(Layer.provide(PostgresListing)), {
		legacyData: false,
	})
	const Deliveries = WebhookDeliveryStoreObjects.pipe(
		Layer.provide([
			Model,
			ClusterSigningKey,
			Mac.layerWebCrypto,
			SecureRandom.layerWebCrypto,
			Layer.succeed(WebhookDeliveryRequiresProxy, true),
		]),
	)
	const Fanout = WebhookFanoutContinuationObjects.pipe(
		Layer.provide([PostgresListing, Model, Deliveries, Digest.layerWebCrypto]),
	)
	return Layer.mergeAll(Model, Deliveries).pipe(
		Layer.provideMerge(
			Events.pipe(Layer.provide([Model, Deliveries, Fanout, Digest.layerWebCrypto])),
		),
		Layer.provideMerge(PostgresListing),
		Layer.provide(platform),
	)
}
