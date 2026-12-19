import { AgentGitIdentity } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export { AgentGitIdentity } from "@checkfu/sdk/Schemas"

/** Stored for an agent without its own identity: its sessions commit as Checkfu. */
export const NO_AGENT_GIT_IDENTITY = ""

const identityJson = Schema.fromJsonString(AgentGitIdentity)
const encodeIdentity = Schema.encodeSync(identityJson)
const readIdentity = Schema.decodeOption(identityJson)

export const encodeAgentGitIdentity = (identity: AgentGitIdentity | null | undefined): string =>
	identity === null || identity === undefined ? NO_AGENT_GIT_IDENTITY : encodeIdentity(identity)

export const decodeAgentGitIdentity = (text: string): AgentGitIdentity | undefined =>
	text === NO_AGENT_GIT_IDENTITY ? undefined : Option.getOrUndefined(readIdentity(text))
