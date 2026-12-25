import * as Schema from "effect/Schema"
import { InboundBindingType } from "./InboundSources.ts"
import { PositiveInt, ResourceId } from "./SchemaPrimitives.ts"
import { SessionStatusIdle } from "./SessionEventNames.ts"

const ACCEPTED_PLATFORM_EVENTS = [
	"session.status_idled",
	"session.status_terminated",
	"session.outputs_recorded",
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

type AcceptedPlatformEvent = (typeof ACCEPTED_PLATFORM_EVENTS)[number]
// Files written for an earlier release may name these two. An artifact is not published, so nothing sends them.
type UnsentPlatformEvent = "artifact.published" | "artifact.unpublished"

/** The platform events that start a run of an Automation waiting for them. */
export const AUTOMATION_PLATFORM_EVENTS = ACCEPTED_PLATFORM_EVENTS.filter(
	(event): event is Exclude<AcceptedPlatformEvent, UnsentPlatformEvent> =>
		event !== "artifact.published" && event !== "artifact.unpublished",
)

const dedupeReference = /^\{\{\s*trigger\.body((?:\.[A-Za-z_][A-Za-z0-9_-]*)+)\s*\}\}$/u

export const AutomationTriggerDedupe = Schema.String.check(
	Schema.isMaxLength(256),
	Schema.isPattern(dedupeReference, { expected: "{{ trigger.body.<field> }}" }),
)

export const AutomationPlatformTrigger = Schema.Struct({
	event: Schema.Union([Schema.Literals(ACCEPTED_PLATFORM_EVENTS), SessionStatusIdle]),
	dedupe: Schema.optionalKey(AutomationTriggerDedupe),
})

export const AutomationPlatformTriggers = Schema.Array(AutomationPlatformTrigger).check(
	Schema.makeFilter(
		(triggers) => new Set(triggers.map(({ event }) => event)).size === triggers.length,
		{ title: "Each platform event must appear at most once." },
	),
	Schema.isMaxLength(ACCEPTED_PLATFORM_EVENTS.length),
)

const AutomationCredentialReference = Schema.Struct({
	vault_id: ResourceId,
	credential_id: ResourceId,
})
export const AutomationCredential = Schema.optionalKey(AutomationCredentialReference)

export {
	EndpointWebhookSource,
	InboundBindingType,
	isEndpointWebhookSource,
} from "./InboundSources.ts"

export const InboundBindingId = Schema.String.check(
	Schema.isPattern(/^inb_[0-9a-f]{24}$/u, { expected: "an incoming binding ID (inb_...)" }),
)
export const AutomationIncomingTrigger = Schema.Struct({
	id: InboundBindingId,
	type: InboundBindingType,
	event: Schema.optionalKey(Schema.String),
})

// Accept changes with the polling codec, which adds the outbound URL policy and interval limits.
export const AutomationHttpPollingShape = Schema.Struct({
	url: Schema.String,
	every_seconds: PositiveInt,
	cursor_parameter: Schema.optionalKey(Schema.String),
	credential: AutomationCredential,
})

const CatalogPollArgument = Schema.Record(Schema.String, Schema.String)
export const AutomationCatalogPollingShape = Schema.Struct({
	kind: Schema.Literal("catalog"),
	source: Schema.String,
	poll: Schema.String,
	every_seconds: PositiveInt,
	settings: Schema.optionalKey(CatalogPollArgument),
	inputs: Schema.optionalKey(CatalogPollArgument),
	credential: AutomationCredentialReference,
})

export const AutomationPollingShape = Schema.Union([
	AutomationCatalogPollingShape,
	AutomationHttpPollingShape,
])
