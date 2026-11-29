import * as DomainHttp from "@alchemy.run/domain/Http"
import { WebhooksDomainApi } from "@checkfu/domain/Webhooks.model"
import * as Http from "alchemy/Http"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpRouter from "effect/http/HttpRouter"
import * as Layer from "effect/Layer"

export const WebhooksHttp = DomainHttp.toHttpApi(WebhooksDomainApi, {
	expose: ["CreateWebhookEndpoint", "DeleteWebhookEndpoint", "ListWebhooks"],
})

export const WebhooksRoutes = HttpApiBuilder.layer(WebhooksHttp.api, {
	openapiPath: "/openapi.json",
}).pipe(Layer.provide(WebhooksHttp.layer))

export const webhooksFetch = HttpRouter.toHttpEffect(
	WebhooksRoutes.pipe(Layer.provide(Http.Platform)),
)
