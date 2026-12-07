import {
	AutomationCronSchedule,
	AutomationSessionInputs,
	MAX_IDENTIFIER_LENGTH,
	NonNegativeInt,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import { onceText, onceTime } from "./OnceTime.ts"

export { AutomationSessionInputs }

export {
	AutomationDescription,
	AutomationName,
	AutomationRunError,
	AutomationTrigger,
	CronExpression,
	MAX_AUTOMATION_ID_LENGTH,
	MAX_AUTOMATION_NAME_LENGTH,
	MAX_CRON_EXPRESSION_LENGTH,
	MAX_TIMEZONE_LENGTH,
	NonNegativeInt,
	PositiveInt,
	Timezone,
} from "@checkfu/sdk/Schemas"

export const LAST_INSTANT = 8_640_000_000_000_000

// Zero is a once time that does not name a real instant; decisions refuse it.
// Stored defaults use the same empty ID and zero version as the Automation snapshot.
export const StoredAutomationDefaultId = Schema.String.check(
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
)

export const OnceInstant = Schema.String.pipe(
	Schema.decodeTo(
		NonNegativeInt.check(Schema.isLessThanOrEqualTo(LAST_INSTANT)),
		SchemaTransformation.transform({ decode: onceTime, encode: onceText }),
	),
)

export const AutomationSchedule = Schema.Union([
	AutomationCronSchedule,
	Schema.Struct({ type: Schema.Literal("once"), at: OnceInstant }),
])
export type AutomationSchedule = typeof AutomationSchedule.Type

export const NO_SESSION_INPUTS: AutomationSessionInputs = {
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
	approvals: "refuse",
}

export const overrideAutomationSessionInputs = (
	defaults: AutomationSessionInputs,
	override: Partial<AutomationSessionInputs>,
): AutomationSessionInputs => ({
	resources: override.resources ?? defaults.resources,
	vault_ids: override.vault_ids ?? defaults.vault_ids,
	mcp_server_credentials: override.mcp_server_credentials ?? defaults.mcp_server_credentials,
	machine_credentials: override.machine_credentials ?? defaults.machine_credentials,
	custom_tools: override.custom_tools ?? defaults.custom_tools,
	approvals: override.approvals ?? defaults.approvals,
})

export const hasAutomationSessionInputs = (override: Partial<AutomationSessionInputs>): boolean =>
	Object.keys(NO_SESSION_INPUTS).some((key) => Object.hasOwn(override, key))

export const MAX_AUTOMATION_SESSION_INPUTS_TEXT_LENGTH = 200_000

export const AutomationSessionInputsText = Schema.String.check(
	Schema.isMaxLength(MAX_AUTOMATION_SESSION_INPUTS_TEXT_LENGTH),
)

const sessionInputsJson = Schema.fromJsonString(AutomationSessionInputs)
const encodeSessionInputsJson = Schema.encodeUnknownOption(sessionInputsJson)
const fitsSessionInputsText = Schema.is(AutomationSessionInputsText)

export const encodeSessionInputs = (inputs: AutomationSessionInputs): string | undefined =>
	Option.getOrUndefined(Option.filter(encodeSessionInputsJson(inputs), fitsSessionInputsText))

const storedSessionInputsJson = Schema.fromJsonString(
	Schema.Struct({
		...AutomationSessionInputs.fields,
		approvals: AutomationSessionInputs.fields.approvals.pipe(
			Schema.withDecodingDefaultKey(Effect.succeed("refuse")),
		),
	}),
)

export const decodeSessionInputs = Schema.decodeOption(storedSessionInputsJson)

export const MAX_PAUSE_REASON_LENGTH = 128

export const PAUSED_MANUALLY = "manual"
export const SCHEDULE_EXHAUSTED = "schedule_exhausted"

export const PauseReason = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_PAUSE_REASON_LENGTH),
)
