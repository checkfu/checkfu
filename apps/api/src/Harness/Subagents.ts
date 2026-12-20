import type { AgentVersionSnapshot } from "@checkfu/domain/Agent"
import type { SubagentAgent } from "@checkfu/pi/session-protocol"

export const MAX_SUBAGENT_NAME_LENGTH = 64
const MAX_SUBAGENT_DESCRIPTION_LENGTH = 1024

/** How a listed agent appears in the roster its parent's model reads. */
export const subagentAgentOf = (
	listed: Pick<AgentVersionSnapshot, "name" | "description">,
): SubagentAgent => ({
	name: listed.name,
	...(listed.description === null
		? {}
		: { description: listed.description.slice(0, MAX_SUBAGENT_DESCRIPTION_LENGTH) }),
})
