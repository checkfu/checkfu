import * as Schema from "effect/Schema"

export const EndpointWebhookSource = Schema.Literals([
	"clerk",
	"paddle",
	"polar",
	"resend",
	"stripe",
])
export const isEndpointWebhookSource = Schema.is(EndpointWebhookSource)
export const InboundBindingType = Schema.Literals([
	"webhook",
	"discord",
	"github",
	"linear",
	"notion",
	...EndpointWebhookSource.literals,
])

export const inboundWebhookEvents = {
	webhook: [],
	discord: [],
	github: ["issues.opened", "issues.closed", "pull_request.opened", "pull_request.closed"],
	linear: ["Issue.create", "Issue.update"],
	notion: ["page.created", "page.content_updated"],
	clerk: ["user.created", "user.updated", "user.deleted"],
	paddle: ["transaction.completed", "transaction.payment_failed", "subscription.canceled"],
	polar: ["order.paid", "order.refunded", "subscription.canceled"],
	resend: ["email.received", "email.delivered", "email.bounced"],
	stripe: ["checkout.session.completed", "payment_intent.payment_failed", "charge.refunded"],
} as const satisfies Readonly<Record<typeof InboundBindingType.Type, ReadonlyArray<string>>>
