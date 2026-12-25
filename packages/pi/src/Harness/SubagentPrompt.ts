import { SUBAGENT_SESSION_TOOLS } from "../Protocol/Subagents.ts"
import type { Subagents } from "../Protocol/Subagents.ts"

export const rosterSection = (config: Subagents): string => {
	const agents = config.agents ?? []
	const [start, ...follow] = SUBAGENT_SESSION_TOOLS
	const lines = [
		`${start} starts a subagent as a session of its own, with your agent or the listed agent you name, on its own copy of the workspace as you last saved it. Its changes stay in its copy until you merge them. It keeps running while you work: follow it with ${follow.join(", ")}.`,
		agents.length === 0
			? "Every subagent is a copy of you."
			: "Leave out agent for a copy of you, or name one of these agents:",
		...agents.map(({ name, description }) =>
			description === undefined || description.length === 0
				? `- ${name}`
				: `- ${name}: ${description}`,
		),
	]
	return lines.join("\n")
}
