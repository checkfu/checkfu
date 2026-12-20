import * as Schema from "effect/Schema"
import { CredentialReference } from "../Providers/Credentials.ts"
import { BuiltinTools } from "./BuiltinTools.ts"
import { AgentEffort } from "./ModelEffort.ts"

/** The in-turn subagent tool of earlier turns, whose calls their events still name. */
export const SUBAGENT_TOOL_NAME = "subagent"
/** The tools that run subagents as sessions of their own, beside the session that started them. */
export const SUBAGENT_SESSION_TOOLS = [
	"subagent_start",
	"subagent_read",
	"subagent_message",
	"subagent_wait",
	"subagent_stop",
	"subagent_list",
] as const
/** The name of one of the subagent session tools. */
export type SubagentSessionToolName = (typeof SUBAGENT_SESSION_TOOLS)[number]
export const MAX_CONCURRENT_SUBAGENTS = 8
export const MAX_SUBAGENT_AGENTS = 8
const MAX_SUBAGENT_NAME_LENGTH = 64
const MAX_SUBAGENT_DESCRIPTION_LENGTH = 1024

/** Another agent the model can delegate to: its own prompt, model, effort and built-in tools. */
export const SubagentAgent = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SUBAGENT_NAME_LENGTH)),
	description: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(MAX_SUBAGENT_DESCRIPTION_LENGTH)),
	),
	system: Schema.NullOr(Schema.String),
	provider: Schema.String.check(Schema.isMinLength(1)),
	modelId: Schema.String.check(Schema.isMinLength(1)),
	modelCredentialId: Schema.optionalKey(CredentialReference),
	effort: Schema.optionalKey(AgentEffort),
	builtins: Schema.optionalKey(BuiltinTools),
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

interface ModelBinding {
	readonly provider: string
	readonly modelCredentialId?: string | undefined
}

/**
 * Model requests find their credential by provider, so every model of one provider in a turn must use the same
 * credential, or none.
 */
export const subagentCredentialConflict = (
	coordinator: ModelBinding,
	subagents: Subagents | undefined,
): string | undefined => {
	const bindings = new Map<string, string | undefined>([
		[coordinator.provider, coordinator.modelCredentialId],
	])
	for (const agent of subagents?.agents ?? []) {
		if (!bindings.has(agent.provider)) {
			bindings.set(agent.provider, agent.modelCredentialId)
		} else if (bindings.get(agent.provider) !== agent.modelCredentialId) {
			return `The subagent "${agent.name}" uses ${agent.provider} with another model credential than an earlier agent of this turn. Use one credential per provider.`
		}
	}
	return undefined
}
