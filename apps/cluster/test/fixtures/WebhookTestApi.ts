import * as Docker from "@alchemy.run/docker"
import { WebhookDeliveryStore } from "@checkfu/api/Webhooks/WebhookDeliveryStore"
import {
	WebhookEvents,
	WebhookPublicationEventType,
	WebhookResourceType,
} from "@checkfu/domain/Webhook/WebhookEvents.external"
import { WebhookId } from "@checkfu/sdk/Schemas"
import * as Http from "alchemy/Http"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import WebhooksLive from "../../src/Docker/Webhooks.ts"
import { webhooksServiceProps } from "../../src/Docker/WebhooksApi.ts"
import { WebhooksRoutes } from "../../src/Http.ts"

const fixtureToken = Config.Redacted("CHECKFU_CLUSTER_FIXTURE_TOKEN").pipe(Effect.orDie)

const PublishedEvent = Schema.Struct({
	event_id: Schema.String,
	event_type: WebhookPublicationEventType,
	resource_type: WebhookResourceType,
	resource_id: Schema.String,
	occurred_at: Schema.Int,
})

const Probes = Layer.unwrap(
	Effect.gen(function* () {
		const events = yield* WebhookEvents
		const deliveries = yield* WebhookDeliveryStore
		const token = yield* fixtureToken
		const allowed = Effect.map(
			HttpServerRequest.HttpServerRequest,
			(request) => request.headers["x-checkfu-cluster-fixture"] === Redacted.value(token),
		)
		return Layer.mergeAll(
			HttpRouter.add(
				"POST",
				"/events",
				Effect.gen(function* () {
					if (!(yield* allowed)) {
						return HttpServerResponse.empty({ status: 403 })
					}
					yield* events.publish(yield* HttpServerRequest.schemaBodyJson(PublishedEvent))
					return HttpServerResponse.empty({ status: 202 })
				}).pipe(Effect.orDie),
			),
			HttpRouter.add(
				"GET",
				"/webhooks/:webhook_id/deliveries",
				Effect.gen(function* () {
					if (!(yield* allowed)) {
						return HttpServerResponse.empty({ status: 403 })
					}
					const { webhook_id } = yield* HttpRouter.schemaParams(
						Schema.Struct({ webhook_id: WebhookId }),
					)
					return yield* HttpServerResponse.json(yield* deliveries.listDeliveries(webhook_id, {}))
				}).pipe(Effect.orDie),
			),
		)
	}),
)

export default class WebhookTestApi extends Docker.Service<WebhookTestApi>()(
	"WebhookTestApi",
	Effect.gen(function* () {
		const props = yield* webhooksServiceProps
		const token = yield* fixtureToken
		return {
			...props,
			main: import.meta.url,
			name: props.name + "-fixture",
			environment: { ...props.environment, CHECKFU_CLUSTER_FIXTURE_TOKEN: token },
		}
	}),
	Effect.gen(function* () {
		const fetch = yield* HttpRouter.toHttpEffect(
			Layer.mergeAll(WebhooksRoutes, Probes).pipe(Layer.provide(Http.Platform)),
		)
		return { fetch }
	}).pipe(Effect.provide(WebhooksLive)),
) {}
