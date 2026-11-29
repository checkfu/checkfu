import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import * as Layer from "effect/Layer"
import { PostgresListing } from "./PostgresListing.ts"

export const hostWebhooks = <ROut, E, RIn>(platform: Layer.Layer<ROut, E, RIn>) =>
	Webhooks.layer(WebhooksHandlersLive.pipe(Layer.provide(PostgresListing)), {
		legacyData: false,
	}).pipe(Layer.provideMerge(PostgresListing), Layer.provide(platform))
