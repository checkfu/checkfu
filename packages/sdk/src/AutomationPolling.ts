import * as Schema from "effect/Schema"
import { AutomationPollingShape } from "./AutomationTriggers.ts"
import { isPublicHttpsWebhookUrl } from "./WebhookUrl.ts"

export const MIN_AUTOMATION_POLL_SECONDS = 60
export const MAX_AUTOMATION_POLL_SECONDS = 86_400

const fields = AutomationPollingShape.fields
export const AutomationPolling = Schema.Struct({
	...fields,
	url: fields.url.check(
		Schema.isMaxLength(4096),
		Schema.makeFilter(isPublicHttpsWebhookUrl, { expected: "a public HTTPS URL" }),
	),
	every_seconds: fields.every_seconds.check(
		Schema.isGreaterThanOrEqualTo(MIN_AUTOMATION_POLL_SECONDS),
		Schema.isLessThanOrEqualTo(MAX_AUTOMATION_POLL_SECONDS),
	),
	cursor_parameter: Schema.optionalKey(
		Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u)),
	),
})
export type AutomationPolling = typeof AutomationPolling.Type
