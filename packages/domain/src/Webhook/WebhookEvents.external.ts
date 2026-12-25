import { WEBHOOK_EVENT_TYPES } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { WebhookEventSubjects } from "./WebhookTypes.ts"

export const WebhookResourceType = Schema.Literals([
	"agent",
	"environment",
	"session",
	"automation",
	"automation_run",
	"eval_run",
	"artifact",
	"vault",
	"vault_credential",
	"memory_store",
	"file",
	"inbound_channel",
	"budget",
	"webhook",
])
export type WebhookResourceType = typeof WebhookResourceType.Type

export const WebhookPublicationEventType = Schema.Literals(WEBHOOK_EVENT_TYPES)
export type WebhookPublicationEventType = typeof WebhookPublicationEventType.Type

export interface WebhookEventPublication {
	readonly event_id: string
	readonly event_type: WebhookPublicationEventType
	readonly resource_type: WebhookResourceType
	readonly resource_id: string
	readonly occurred_at: number
	readonly workspace_id?: WorkspaceId
	readonly vault_id?: string
	readonly automation_id?: string
	readonly agent_id?: string
	readonly session_id?: string
	/** The turn of a Session's own event. Automations read it; a delivery leaves it out. */
	readonly turn?: number
	readonly data?: Readonly<Record<string, Schema.Json>>
}

export interface CustomWebhookEventPublication {
	readonly event_id: string
	readonly event_type: string
	readonly resource_type: string
	readonly resource_id: string
	readonly occurred_at: number
	readonly workspace_id?: WorkspaceId
	readonly vault_id?: string
	readonly automation_id?: string
	readonly agent_id?: string
	readonly session_id?: string
	readonly data?: Readonly<Record<string, Schema.Json>>
}

/** The agent, session and automation an event is about, from what it names and what its resource is. */
export const webhookEventSubjects = (
	event: Pick<
		CustomWebhookEventPublication,
		"resource_type" | "resource_id" | "agent_id" | "session_id" | "automation_id"
	>,
): WebhookEventSubjects => ({
	agent_id: event.agent_id ?? (event.resource_type === "agent" ? event.resource_id : undefined),
	session_id:
		event.session_id ?? (event.resource_type === "session" ? event.resource_id : undefined),
	automation_id:
		event.automation_id ?? (event.resource_type === "automation" ? event.resource_id : undefined),
})

export interface WebhookEventsService {
	readonly publish: (event: WebhookEventPublication) => Effect.Effect<void>
	readonly publishCustom?: (event: CustomWebhookEventPublication) => Effect.Effect<void>
}

export class WebhookEvents extends Context.Service<WebhookEvents, WebhookEventsService>()(
	"Checkfu/WebhookEvents",
) {}

export const WebhookEventsNoop: Layer.Layer<WebhookEvents> = Layer.succeed(WebhookEvents, {
	publish: () => Effect.void,
	publishCustom: () => Effect.void,
})
