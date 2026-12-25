import { CheckfuApi, SessionTokenAccess, endpointAccess, operationScope } from "@checkfu/sdk/Api"
import { WebhookEventEnvelope } from "@checkfu/sdk/WebhookVerification"
import * as HttpApi from "effect/http-api/HttpApi"
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as Context from "effect/Context"
import * as OpenApi from "effect/http-api/OpenApi"
import * as Option from "effect/Option"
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

/** Every operation says who may call it, as x-checkfu-access; an endpoint that declares nobody stops the export. */
export const withAccess = <Id extends string, Groups extends HttpApiGroup.Constraint>(
	api: HttpApi.HttpApi<Id, Groups>,
	spec: OpenApi.OpenAPISpec,
): OpenApi.OpenAPISpec => {
	const paths: OpenApi.OpenAPISpecPaths = { ...spec.paths }
	HttpApi.reflect(api, {
		onGroup: () => undefined,
		onEndpoint: ({ group, endpoint }) => {
			const principals = endpointAccess(endpoint)
			if (principals === undefined) {
				throw new Error(
					`${group.identifier}.${endpoint.identifier} declares no access. Annotate its group with ApiAccess in packages/sdk/src/Api.ts.`,
				)
			}
			const path = endpoint.path.replaceAll(/:(\w+)/gu, "{$1}")
			const method = endpoint.method.toLowerCase()
			const item = paths[path]
			const operation =
				method === "get" ||
				method === "post" ||
				method === "put" ||
				method === "patch" ||
				method === "delete"
					? item?.[method]
					: undefined
			if (item === undefined || operation === undefined) {
				throw new Error(`${endpoint.method} ${path} is not in the OpenAPI document.`)
			}
			const scopes = Context.getOption(endpoint.annotations, SessionTokenAccess)
			paths[path] = {
				...item,
				[method]: Object.assign({}, operation, {
					"x-checkfu-access": {
						principals,
						...(principals.includes("named_key")
							? { key_scope: operationScope(group, endpoint) }
							: {}),
						...(Option.isSome(scopes) ? { session_token_scopes: scopes.value } : {}),
					},
				}),
			}
		},
	})
	return { ...spec, paths }
}

const GrowingField = Schema.StructWithRest(
	Schema.Struct({ allOf: Schema.Tuple([Schema.Struct({ enum: Schema.Json })]) }),
	[Schema.Record(Schema.String, Schema.Json)],
)
const isGrowingField = Schema.is(GrowingField)

/** Effect puts the values a growing field has today inside `allOf`; code generators read `enum` beside `type`. */
const listed = ({ allOf: [known], ...rest }: typeof GrowingField.Type): Schema.JsonObject => ({
	...rest,
	...known,
})

const EventsOrLater = Schema.Struct({
	anyOf: Schema.Tuple([
		Schema.Json,
		Schema.Struct({
			properties: Schema.Struct({
				type: Schema.Struct({
					allOf: Schema.Tuple([Schema.Struct({ "x-forge-later-event": Schema.Literal(true) })]),
				}),
			}),
		}),
	]),
})
const isEventsOrLater = Schema.is(EventsOrLater)

/** The document lists what exists today: a growing field's values, and events without the place for a later type. */
export const withListedValues = (value: Schema.Json): Schema.Json =>
	isEventsOrLater(value) ? value.anyOf[0] : isGrowingField(value) ? listed(value) : value
const listedValues = (_key: string, value: Schema.Json): Schema.Json => withListedValues(value)

const buildOpenApiJson = <Id extends string, Groups extends HttpApiGroup.Constraint>(
	api?: HttpApi.HttpApi<Id, Groups>,
): string =>
	`${JSON.stringify(api === undefined ? withWebhooks(withAccess(CheckfuApi, OpenApi.fromApi(CheckfuApi, { includeAnnotationKey }))) : OpenApi.fromApi(api, { includeAnnotationKey }), listedValues, 2)}\n`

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
