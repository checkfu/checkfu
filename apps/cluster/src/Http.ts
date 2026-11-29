import * as DomainHttp from "@alchemy.run/domain/Http"
import { WebhookDeliveryStore } from "@checkfu/api/Webhooks/WebhookDeliveryStore"
import { WebhookEvents, WebhookResourceType } from "@checkfu/domain/Webhook/WebhookEvents.external"
import { WebhooksDomainApi } from "@checkfu/domain/Webhooks.model"
import { WebhookEventType, WebhookId } from "@checkfu/sdk/Schemas"
import * as Http from "alchemy/Http"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

export const WebhooksHttp = DomainHttp.toHttpApi(WebhooksDomainApi, {
	expose: ["CreateWebhookEndpoint", "DeleteWebhookEndpoint", "ListWebhooks"],
})

const PublishedEvent = Schema.Struct({
	event_id: Schema.String,
	event_type: WebhookEventType,
	resource_type: WebhookResourceType,
	resource_id: Schema.String,
	occurred_at: Schema.Int,
})

const Probes = Layer.unwrap(
	Effect.gen(function* () {
		const events = yield* WebhookEvents
		const deliveries = yield* WebhookDeliveryStore
		return Layer.mergeAll(
			HttpRouter.add(
				"POST",
				"/events",
				Effect.gen(function* () {
					yield* events.publish(yield* HttpServerRequest.schemaBodyJson(PublishedEvent))
					return HttpServerResponse.empty({ status: 202 })
				}).pipe(Effect.orDie),
			),
			HttpRouter.add(
				"GET",
				"/webhooks/:webhook_id/deliveries",
				Effect.gen(function* () {
					const { webhook_id } = yield* HttpRouter.schemaParams(
						Schema.Struct({ webhook_id: WebhookId }),
					)
					return yield* HttpServerResponse.json(yield* deliveries.listDeliveries(webhook_id, {}))
				}).pipe(Effect.orDie),
			),
		)
	}),
)

export const webhooksFetch = HttpRouter.toHttpEffect(
	Layer.mergeAll(
		HttpApiBuilder.layer(WebhooksHttp.api, { openapiPath: "/openapi.json" }).pipe(
			Layer.provide(WebhooksHttp.layer),
		),
		Probes,
	).pipe(Layer.provide(Http.Platform)),
)
