import { AgentSubagents } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export { AgentSubagents } from "@checkfu/sdk/Schemas"

export const NO_AGENT_SUBAGENTS = ""
export const MAX_AGENT_SUBAGENTS_TEXT_LENGTH = 4096

const subagentsJson = Schema.fromJsonString(AgentSubagents)
const encodeSubagents = Schema.encodeSync(subagentsJson)
const readSubagents = Schema.decodeOption(subagentsJson)

export const encodeAgentSubagents = (subagents: AgentSubagents | null): string =>
	subagents === null ? NO_AGENT_SUBAGENTS : encodeSubagents(subagents)

export const decodeAgentSubagents = (text: string): AgentSubagents | null =>
	text === NO_AGENT_SUBAGENTS ? null : Option.getOrNull(readSubagents(text))
