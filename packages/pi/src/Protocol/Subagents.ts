import * as Schema from "effect/Schema"

/** The in-turn subagent tool of earlier turns, whose calls their events still name. */
export const SUBAGENT_TOOL_NAME = "subagent"
/** The tools that run subagents as sessions of their own, beside the session that started them. */
export const SUBAGENT_SESSION_TOOLS = [
	"subagent_start",
	"subagent_read",
	"subagent_message",
	"subagent_wait",
	"subagent_diff",
	"subagent_merge",
	"subagent_stop",
	"subagent_list",
] as const
/** The name of one of the subagent session tools. */
export type SubagentSessionToolName = (typeof SUBAGENT_SESSION_TOOLS)[number]
export const MAX_CONCURRENT_SUBAGENTS = 8
export const MAX_SUBAGENT_AGENTS = 8
const MAX_SUBAGENT_NAME_LENGTH = 64
const MAX_SUBAGENT_DESCRIPTION_LENGTH = 1024

/** A listed agent the model can name when it starts a subagent session. */
export const SubagentAgent = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SUBAGENT_NAME_LENGTH)),
	description: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(MAX_SUBAGENT_DESCRIPTION_LENGTH)),
	),
})
export type SubagentAgent = typeof SubagentAgent.Type

/** Lets the model start subagents as sessions of their own. */
export const Subagents = Schema.Struct({
	maxConcurrent: Schema.Int.check(
		Schema.isGreaterThanOrEqualTo(1),
		Schema.isLessThanOrEqualTo(MAX_CONCURRENT_SUBAGENTS),
	),
	agents: Schema.optionalKey(
		Schema.Array(SubagentAgent).check(
			Schema.isMaxLength(MAX_SUBAGENT_AGENTS),
			Schema.makeFilter(
				(agents) =>
					new Set(agents.map(({ name }) => name)).size === agents.length ||
					"Each subagent name can be listed once.",
			),
		),
	),
})
export type Subagents = typeof Subagents.Type
