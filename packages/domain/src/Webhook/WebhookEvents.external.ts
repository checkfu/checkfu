import { WEBHOOK_EVENT_TYPES } from "@checkfu/sdk/Schemas"
import type { WebhookEventType } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

export const WebhookResourceType = Schema.Literals([
	"agent",
	"environment",
	"session",
	"automation",
	"automation_run",
	"artifact",
	"vault",
	"vault_credential",
	"memory_store",
	"webhook",
])
export type WebhookResourceType = typeof WebhookResourceType.Type

type DeploymentWebhookAlias = Extract<
	WebhookEventType,
	`deployment.${string}` | `deployment_run.${string}`
>

/** Deployment aliases are selected for a subscriber after the fan-out callback. */
export const WebhookPublicationEventType = Schema.Literals(
	WEBHOOK_EVENT_TYPES.filter(
		(event): event is Exclude<WebhookEventType, DeploymentWebhookAlias> =>
			!event.startsWith("deployment.") && !event.startsWith("deployment_run."),
	),
)
export type WebhookPublicationEventType = typeof WebhookPublicationEventType.Type

export interface WebhookEventPublication {
	readonly event_id: string
	readonly event_type: WebhookPublicationEventType
	readonly resource_type: WebhookResourceType
	readonly resource_id: string
	readonly occurred_at: number
	readonly vault_id?: string
	readonly automation_id?: string
}

export interface WebhookEventsService {
	readonly publish: (event: WebhookEventPublication) => Effect.Effect<void>
}

export class WebhookEvents extends Context.Service<WebhookEvents, WebhookEventsService>()(
	"Checkfu/WebhookEvents",
) {}

export const WebhookEventsNoop: Layer.Layer<WebhookEvents> = Layer.succeed(WebhookEvents, {
	publish: () => Effect.void,
})
