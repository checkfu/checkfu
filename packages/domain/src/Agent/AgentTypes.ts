import { NonEmptyString } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export const AgentModel = Schema.Struct({
	id: NonEmptyString,
	provider_credential_id: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
})
export type AgentModel = typeof AgentModel.Type

export {
	AgentDescription,
	AgentHarness,
	AgentName,
	AgentSystem,
	MAX_AGENT_DESCRIPTION_LENGTH,
	MAX_AGENT_NAME_LENGTH,
	MAX_AGENT_SYSTEM_LENGTH,
	NonEmptyString,
	NonNegativeInt,
	PositiveInt,
} from "@checkfu/sdk/Schemas"
