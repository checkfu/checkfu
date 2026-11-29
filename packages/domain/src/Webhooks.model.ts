import * as Domain from "@alchemy.run/domain"
import * as Layer from "effect/Layer"
import {
	ExpirePreviousWebhookSecrets,
	ExpirePreviousWebhookSecretsLive,
} from "./Webhook/ExpirePreviousWebhookSecrets.policy.ts"
import { ListWebhooks, ListWebhooksLive } from "./Webhook/ListWebhooks.query.ts"
import { WebhookEndpoint } from "./Webhook/WebhookEndpoint.aggregate.ts"
import { WebhookListing, WebhookListingLive } from "./Webhook/WebhookListing.projection.ts"
import { WebhookSubscriptionHistory } from "./Webhook/WebhookSubscriptionHistory.view.ts"

export class Webhooks extends Domain.Model("Webhooks", {
	aggregates: [WebhookEndpoint],
	views: [WebhookSubscriptionHistory],
	policies: [ExpirePreviousWebhookSecrets],
	projections: [WebhookListing],
	queries: [ListWebhooks],
	invariants: {
		SubscriptionHistoryMatchesEndpoint: (m) =>
			m.WebhookEndpoint.every((endpoint) => {
				const history = m.WebhookSubscriptionHistory.find((view) => view.id === endpoint.id)
				if (endpoint.state.status === "") {
					return history === undefined
				}
				return (
					history !== undefined &&
					history.state.active === (endpoint.state.status === "active") &&
					history.state.definition_revision === endpoint.state.definition_revision &&
					history.state.event_types === endpoint.state.event_types
				)
			}),
	},
	sometimes: {
		AnEndpointIsCreated: (m) => m.WebhookEndpoint.some((w) => w.state.status === "active"),
		AnEndpointRotatesItsSecret: (m) =>
			m.WebhookEndpoint.some((w) =>
				[
					w.state.status === "active",
					w.state.secret_revision >= 2,
					w.state.previous_secret_revision >= 1,
				].every((ok) => ok),
			),
		AnEndpointExpiresItsPreviousSecret: (m) =>
			m.WebhookEndpoint.some((w) =>
				[
					w.state.status === "active",
					w.state.secret_revision >= 2,
					w.state.previous_secret_revision === 0,
				].every((ok) => ok),
			),
		AnEndpointIsPaused: (m) => m.WebhookEndpoint.some((w) => w.state.status === "paused"),
		AnEndpointIsDisabledByRedirect: (m) =>
			m.WebhookEndpoint.some((w) => w.state.status === "disabled_redirect"),
		AnEndpointIsDisabledBySustainedFailure: (m) =>
			m.WebhookEndpoint.some((w) => w.state.status === "disabled_sustained_failure"),
		AnEndpointIsDeleted: (m) => m.WebhookEndpoint.some((w) => w.state.status === "deleted"),
	},
}) {}

export class WebhooksDomainApi extends Domain.Api("WebhooksDomainApi", {
	model: Webhooks,
	commands: [
		"CreateWebhookEndpoint",
		"UpdateWebhookEndpoint",
		"PauseWebhookEndpoint",
		"ResumeWebhookEndpoint",
		"RotateWebhookSecret",
		"ExpirePreviousWebhookSecret",
		"RecordWebhookOutcome",
		"DeleteWebhookEndpoint",
		"ClaimWebhookIdempotencyKey",
	],
	queries: ["ListWebhooks"],
}) {}

export const WebhooksHandlersLive = Layer.mergeAll(
	ExpirePreviousWebhookSecretsLive,
	WebhookListingLive,
	ListWebhooksLive,
)
