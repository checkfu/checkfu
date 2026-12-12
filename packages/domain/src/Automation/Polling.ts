import { AutomationPolling, MAX_AUTOMATION_EACH_ITEMS } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export const AutomationPollingText = Schema.String.check(Schema.isMaxLength(16_384))
export const AutomationPollingSetting = AutomationPollingText.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed("")),
	Schema.withConstructorDefault(Effect.succeed("")),
)
const CustomPollCursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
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

const PollPage = Schema.Struct({
	items: Schema.Array(Schema.Json).check(Schema.isMaxLength(MAX_AUTOMATION_EACH_ITEMS)),
	cursor: Schema.NullOr(CustomPollCursor),
})

export const CatalogPollPage = Schema.Struct({
	items: Schema.Array(
		Schema.Struct({ id: Schema.String, occurredAt: Schema.String, payload: Schema.Json }),
	).check(Schema.isMaxLength(MAX_AUTOMATION_EACH_ITEMS)),
	cursor: AutomationPollCursor,
})

export const decodeAutomationPollPage = Schema.decodeUnknownOption(PollPage)

export const automationPollUrl = (
	url: string,
	parameter: string | undefined,
	cursor: string | null,
): string => {
	const target = new URL(url)
	const name = parameter ?? "cursor"
	if (cursor === null) {
		target.searchParams.delete(name)
	} else {
		target.searchParams.set(name, cursor)
	}
	return target.toString()
}

export const automationPollKey = (revision: number, activation: number, at: number) =>
	`poll:${revision}:${activation}:${at}`
