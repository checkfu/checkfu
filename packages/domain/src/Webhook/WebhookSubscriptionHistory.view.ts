import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { WebhookEndpoint } from "./WebhookEndpoint.aggregate.ts"
import { NonNegativeInt, PositiveInt, WebhookEventFilterList } from "./WebhookTypes.ts"

const subscriptionFields = {
	active: Schema.Boolean,
	definition_revision: PositiveInt,
	event_types: WebhookEventFilterList,
}

export class WebhookSubscriptionChanged extends Domain.Event("webhook_subscription.changed", {
	...subscriptionFields,
	occurred_at: NonNegativeInt,
}) {}

export class WebhookSubscriptionHistory extends Domain.View("WebhookSubscriptionHistory", {
	version: 1,
	from: [WebhookEndpoint],
	key: WebhookEndpoint,
	state: Schema.NullOr(Schema.Struct(subscriptionFields)),
	initial: null,
	keyOf: {
		WebhookEndpoint: ({ source, event, envelope }) => {
			switch (event._tag) {
				case "webhook.retained":
					return envelope.seq === 1 ? source : undefined
				case "webhook.created":
				case "webhook.updated":
				case "webhook.paused":
				case "webhook.resumed":
				case "webhook.disabled_by_health":
				case "webhook.deleted":
					return source
				default:
					return undefined
			}
		},
	},
	evolve: {
		"webhook.retained": (state, { endpoint }) =>
			state ?? {
				active: endpoint.status === "active",
				definition_revision: endpoint.definition_revision,
				event_types: endpoint.event_types,
			},
		"webhook.created": (state, event) =>
			state ?? { active: true, definition_revision: 1, event_types: event.event_types },
		"webhook.updated": (state, event) =>
			state === null
				? null
				: {
						active: event.reactivated || state.active,
						definition_revision: state.definition_revision + 1,
						event_types: event.event_types,
					},
		"webhook.paused": (state) => (state === null ? null : { ...state, active: false }),
		"webhook.resumed": (state) =>
			state === null
				? null
				: {
						...state,
						active: true,
						definition_revision: state.definition_revision + 1,
					},
		"webhook.disabled_by_health": (state) => (state === null ? null : { ...state, active: false }),
		"webhook.deleted": (state) => (state === null ? null : { ...state, active: false }),
	},
	events: [WebhookSubscriptionChanged],
	emit: {
		WebhookEndpoint: (event, { after, at }) =>
			after === null
				? undefined
				: new WebhookSubscriptionChanged({
						...after,
						occurred_at:
							event._tag === "webhook.retained"
								? event.endpoint.updated_at
								: DateTime.toEpochMillis(at),
					}),
	},
}) {}
