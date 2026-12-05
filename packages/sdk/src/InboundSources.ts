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
