import * as Schema from "effect/Schema"
import { PositiveInt, ResourceId } from "./SchemaPrimitives.ts"

export const AUTOMATION_PLATFORM_EVENTS = [
	"session.status_idled",
	"session.status_terminated",
	"automation_run.succeeded",
	"automation_run.failed",
	"automation_run.skipped",
	"automation_run.cancelled",
	"artifact.created",
	"artifact.version_added",
	"artifact.published",
	"artifact.unpublished",
	"artifact.deleted",
	"memory_store.created",
	"memory_store.archived",
	"memory_store.deleted",
	"file.created",
	"file.deleted",
] as const

const dedupeReference = /^\{\{\s*trigger\.body((?:\.[A-Za-z_][A-Za-z0-9_-]*)+)\s*\}\}$/u

export const AutomationTriggerDedupe = Schema.String.check(
	Schema.isMaxLength(256),
	Schema.isPattern(dedupeReference),
)

export const AutomationPlatformTrigger = Schema.Struct({
	event: Schema.Literals(AUTOMATION_PLATFORM_EVENTS),
	dedupe: Schema.optionalKey(AutomationTriggerDedupe),
})

export const AutomationPlatformTriggers = Schema.Array(AutomationPlatformTrigger).check(
	Schema.isMaxLength(AUTOMATION_PLATFORM_EVENTS.length),
	Schema.makeFilter(
		(triggers) => new Set(triggers.map(({ event }) => event)).size === triggers.length,
		{ title: "Each platform event must appear at most once." },
	),
)

export const AutomationCredential = Schema.optionalKey(
	Schema.Struct({ vault_id: ResourceId, credential_id: ResourceId }),
)

export const InboundBindingId = Schema.String.check(Schema.isPattern(/^inb_[0-9a-f]{24}$/u))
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
export const AutomationIncomingTrigger = Schema.Struct({
	id: InboundBindingId,
	type: InboundBindingType,
	event: Schema.optionalKey(Schema.String),
})

// Accept changes with the polling codec, which adds the outbound URL policy and interval limits.
export const AutomationPollingShape = Schema.Struct({
	url: Schema.String,
	every_seconds: PositiveInt,
	cursor_parameter: Schema.optionalKey(Schema.String),
	credential: AutomationCredential,
})
