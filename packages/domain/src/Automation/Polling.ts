import { AutomationPolling, MAX_AUTOMATION_EACH_ITEMS } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export const MAX_CATALOG_POLL_CURSOR_LENGTH = 32 * 1024
export const AutomationPollCursor = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_CATALOG_POLL_CURSOR_LENGTH),
)

const pollingJson = Schema.fromJsonString(AutomationPolling)
const decodePolling = Schema.decodeOption(pollingJson)
export const encodeAutomationPolling = Schema.encodeSync(pollingJson)
export const decodeAutomationPolling = (value: string | undefined) =>
	value === undefined ? undefined : Option.getOrUndefined(decodePolling(value))

export const CatalogPollPage = Schema.Struct({
	items: Schema.Array(
		Schema.Struct({ id: Schema.String, occurredAt: Schema.String, payload: Schema.Json }),
	).check(Schema.isMaxLength(MAX_AUTOMATION_EACH_ITEMS)),
	cursor: AutomationPollCursor,
})
