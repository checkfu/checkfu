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

export const CustomWebhookVerificationKind = Schema.Literals(["hmac_header", "shared_token"])

export const GitHubWebhookEvents = [
	"issues.opened",
	"issues.closed",
	"pull_request.opened",
	"pull_request.closed",
] as const
export const LinearWebhookEvents = ["Issue.create", "Issue.update"] as const
export const NotionWebhookEvents = ["page.created", "page.content_updated"] as const
