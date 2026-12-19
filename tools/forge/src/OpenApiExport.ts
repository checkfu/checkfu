import { CheckfuApi } from "@checkfu/sdk/Api"
import { WebhookEventEnvelope } from "@checkfu/sdk/WebhookVerification"
import type * as HttpApi from "effect/http-api/HttpApi"
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as OpenApi from "effect/http-api/OpenApi"
import * as Schema from "effect/Schema"

const includeAnnotationKey = (key: string): boolean =>
	key === "x-forge-sensitive" || key === "deprecated"

const webhookHeader = (name: string, description: string) => ({
	name,
	in: "header",
	required: true,
	description,
	schema: { type: "string" },
})

const withWebhooks = (spec: OpenApi.OpenAPISpec) => {
	const document = Schema.toJsonSchemaDocument(WebhookEventEnvelope)
	return {
		...spec,
		webhooks: {
			event: {
				post: {
					summary: "Webhook delivery",
					description:
						"Sent to every Webhook subscribed to data.type. Verify the signature over the raw body before parsing it (unwrapWebhookEvent in the TypeScript SDK). Any 2xx response within 10 seconds counts as delivered.",
					parameters: [
						webhookHeader("webhook-id", "Event ID, reused by retries and redeliveries"),
						webhookHeader("webhook-timestamp", "Unix seconds when this delivery was signed"),
						webhookHeader(
							"webhook-signature",
							"Space-separated v1,<base64 HMAC-SHA256> signatures over <webhook-id>.<webhook-timestamp>.<body>",
						),
					],
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: { $ref: "#/components/schemas/WebhookEventEnvelope" },
							},
						},
					},
					responses: { "200": { description: "Delivered. Any 2xx status counts." } },
				},
			},
		},
		components: {
			...spec.components,
			schemas: {
				...spec.components.schemas,
				...document.definitions,
				WebhookEventEnvelope: document.schema,
			},
		},
	}
}

const buildOpenApiJson = <Id extends string, Groups extends HttpApiGroup.Constraint>(
	api?: HttpApi.HttpApi<Id, Groups>,
): string =>
	`${JSON.stringify(api === undefined ? withWebhooks(OpenApi.fromApi(CheckfuApi, { includeAnnotationKey })) : OpenApi.fromApi(api, { includeAnnotationKey }), null, 2)}\n`

export const exportDeterministicOpenApiJson = <
	Id extends string,
	Groups extends HttpApiGroup.Constraint,
>(
	api?: HttpApi.HttpApi<Id, Groups>,
): string => {
	const first = buildOpenApiJson(api)
	const second = buildOpenApiJson(api)
	if (first !== second) {
		throw new Error(
			"OpenApi.fromApi is non-deterministic: two consecutive exports produced different bytes.",
		)
	}
	return first
}
