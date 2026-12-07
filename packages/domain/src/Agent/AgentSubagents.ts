import { AgentSubagents } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export { AgentSubagents } from "@checkfu/sdk/Schemas"

export const NO_AGENT_SUBAGENTS = ""
export const MAX_AGENT_SUBAGENTS_TEXT_LENGTH = 4096

export const AgentSubagentsText = Schema.String.check(
	Schema.isMaxLength(MAX_AGENT_SUBAGENTS_TEXT_LENGTH),
).pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(NO_AGENT_SUBAGENTS)),
	Schema.withConstructorDefault(Effect.succeed(NO_AGENT_SUBAGENTS)),
)

const subagentsJson = Schema.fromJsonString(AgentSubagents)
const encodeSubagents = Schema.encodeSync(subagentsJson)
const readSubagents = Schema.decodeOption(subagentsJson)

export const encodeAgentSubagents = (subagents: AgentSubagents | null): string =>
	subagents === null ? NO_AGENT_SUBAGENTS : encodeSubagents(subagents)

export const decodeAgentSubagents = (text: string): AgentSubagents | null =>
	text === NO_AGENT_SUBAGENTS ? null : Option.getOrNull(readSubagents(text))
