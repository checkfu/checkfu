import * as Schema from "effect/Schema"
import { AutomationCatalogPollingShape, AutomationHttpPollingShape } from "./AutomationTriggers.ts"
import { parseHttpsAddress } from "./WebhookUrl.ts"

export const MIN_AUTOMATION_POLL_SECONDS = 60
export const MAX_AUTOMATION_POLL_SECONDS = 86_400

const fields = AutomationHttpPollingShape.fields
const every_seconds = fields.every_seconds.check(
	Schema.isGreaterThanOrEqualTo(MIN_AUTOMATION_POLL_SECONDS),
	Schema.isLessThanOrEqualTo(MAX_AUTOMATION_POLL_SECONDS),
)
export const AutomationHttpPolling = Schema.Struct({
	...fields,
	url: fields.url.check(
		Schema.isMaxLength(4096),
		Schema.makeFilter((url: string) => parseHttpsAddress(url) !== null, {
			expected: "a public HTTPS URL",
		}),
	),
	every_seconds,
	cursor_parameter: Schema.optionalKey(
		Schema.String.check(
			Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u, { expected: "a parameter name" }),
		),
	),
})
const catalog = AutomationCatalogPollingShape.fields
const CatalogPollArgument = Schema.Record(
	Schema.String.check(
		Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u, {
			expected: "a name: a letter, then letters, digits or _",
		}),
	),
	Schema.String.check(
		Schema.isPattern(/^[^\p{Cc}]{1,256}$/u, {
			expected: "1 to 256 characters without control characters",
		}),
	),
).check(Schema.isMaxProperties(8))
export const AutomationCatalogPolling = Schema.Struct({
	...catalog,
	source: catalog.source.check(
		Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u, { expected: "a lowercase ID: a-z, 0-9 or -" }),
	),
	poll: catalog.poll.check(
		Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u, { expected: "a lowercase ID: a-z, 0-9 or _" }),
	),
	every_seconds,
	settings: Schema.optionalKey(CatalogPollArgument),
	inputs: Schema.optionalKey(CatalogPollArgument),
})
export const AutomationPolling = Schema.Union([AutomationCatalogPolling, AutomationHttpPolling])
export type AutomationPolling = typeof AutomationPolling.Type
