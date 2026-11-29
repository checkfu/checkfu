import { AutomationSessionInputs } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export { AutomationSessionInputs }

export {
	AutomationDescription,
	AutomationName,
	AutomationRunError,
	AutomationSchedule,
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

export const NO_SESSION_INPUTS: AutomationSessionInputs = {
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
}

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
		machine_credentials: AutomationSessionInputs.fields.machine_credentials.pipe(
			Schema.withDecodingDefaultKey(Effect.succeed([])),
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
