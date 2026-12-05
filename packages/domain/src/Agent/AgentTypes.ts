import { NonEmptyString } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { EMPTY_RESOURCE_METADATA } from "../ResourceMetadata.ts"

export const AgentMetadata = Schema.String.pipe(
	Schema.withConstructorDefault(Effect.succeed(EMPTY_RESOURCE_METADATA)),
)

export const AgentModel = Schema.Struct({
	id: NonEmptyString,
	provider_credential_id: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed(""))),
	effort: Schema.String.pipe(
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
