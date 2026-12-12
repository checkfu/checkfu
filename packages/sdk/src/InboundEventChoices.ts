import { GitHubWebhookEvents, LinearWebhookEvents, NotionWebhookEvents } from "./InboundSources.ts"
import type { InboundBindingType } from "./InboundSources.ts"

export const inboundWebhookEvents = {
	webhook: [],
	discord: [],
	github: GitHubWebhookEvents,
	linear: LinearWebhookEvents,
	notion: NotionWebhookEvents,
	clerk: ["user.created", "user.updated", "user.deleted"],
	paddle: ["transaction.completed", "transaction.payment_failed", "subscription.canceled"],
	polar: ["order.paid", "order.refunded", "subscription.canceled"],
	resend: ["email.received", "email.delivered", "email.bounced"],
	stripe: ["checkout.session.completed", "payment_intent.payment_failed", "charge.refunded"],
} as const satisfies Readonly<Record<typeof InboundBindingType.Type, ReadonlyArray<string>>>
