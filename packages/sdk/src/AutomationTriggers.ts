import * as Schema from "effect/Schema"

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
