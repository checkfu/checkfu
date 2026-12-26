import * as Schema from "effect/Schema"
import { WebhookEventType } from "./Schemas.ts"

export * from "./WebhookSignature.ts"

export const WebhookEventData = Schema.Struct({
	type: WebhookEventType,
	id: Schema.String.annotate({ description: "ID of the resource the event is about" }),
	turn: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	commit_id: Schema.optionalKey(Schema.String),
	restored_from: Schema.optionalKey(Schema.String),
	forked_from_session_id: Schema.optionalKey(Schema.String),
	at_seq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	model: Schema.optionalKey(
		Schema.String.annotate({ description: "The model that retires, on model.retiring events" }),
	),
	retires_on: Schema.optionalKey(Schema.String),
	replaced_by: Schema.optionalKey(Schema.String),
	reason: Schema.optionalKey(
		Schema.String.annotate({
			description:
				"Why the Webhook was turned off, on webhook.disabled events: redirect or sustained_failure",
		}),
	),
	identity_id: Schema.optionalKey(
		Schema.String.annotate({
			description: "The new channel identity, on inbound_channel.identity_created events",
		}),
	),
	vault_id: Schema.optionalKey(
		Schema.String.annotate({ description: "Parent Vault, on vault_credential events" }),
	),
	automation_id: Schema.optionalKey(
		Schema.String.annotate({ description: "Parent Automation, on automation_run events" }),
	),
})
export type WebhookEventData = typeof WebhookEventData.Type

export const WebhookEventEnvelope = Schema.Struct({
	type: Schema.Literal("event"),
	id: Schema.String.annotate({
		description: "Event ID, the same on every delivery of this event",
	}),
	created_at: Schema.String.annotate({ description: "When the event happened, ISO 8601" }),
	data: WebhookEventData,
}).annotate({
	description: "Body of a webhook delivery. Fetch the resource from the API for its details.",
})
export type WebhookEventEnvelope = typeof WebhookEventEnvelope.Type
