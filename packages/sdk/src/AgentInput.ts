import type * as Schema from "effect/Schema"
import type { CreateAgentBody } from "./Api.ts"
import type { AgentHarness, AgentModelWithCredential } from "./Schemas.ts"

export const AGENT_HARNESSES = ["pi"] as const
export const DEFAULT_AGENT_HARNESS = AGENT_HARNESSES[0]
export const SESSION_AUTOMATION_MCP_SERVER = {
	name: "checkfu_followups",
	url: "https://session-automations.checkfu.invalid/mcp",
} as const

export const isAgentHarness = (value: string): value is AgentHarness =>
	value === DEFAULT_AGENT_HARNESS

export const normalizeAgentModel = (
	input: string | AgentModelWithCredential,
): AgentModelWithCredential => (typeof input === "string" ? { id: input } : input)

/**
 * What each optional field means when an agent leaves it out, as an update sends it. A field added to
 * the create body without a value here does not compile.
 */
export const AGENT_FIELD_DEFAULTS = {
	replies_only: false,
	mcp_servers: [],
	tools: [],
	skills: [],
	subagents: null,
	requires_action_timeout_seconds: null,
	git_identity: null,
	default_model_spend_limit_micro_usd: null,
	memory_stores: [],
	turn_timeout_seconds: null,
	stream_idle_timeout_seconds: null,
	max_identical_tool_calls: null,
	max_tool_calls_per_turn: null,
	handoff_tools: [],
} satisfies Record<
	Exclude<keyof CreateAgentBody, "name" | "model" | "system" | "description" | "metadata">,
	Schema.Json
>

export const normalizeAgentCreateBody = ({
	name,
	replies_only,
	model,
	system,
	description,
	metadata,
	mcp_servers,
	tools,
	skills,
	subagents,
	requires_action_timeout_seconds,
	git_identity,
	default_model_spend_limit_micro_usd,
	memory_stores,
	turn_timeout_seconds,
	stream_idle_timeout_seconds,
	max_identical_tool_calls,
	max_tool_calls_per_turn,
	handoff_tools,
}: CreateAgentBody) => ({
	name,
	...(replies_only === undefined ? {} : { replies_only }),
	model: normalizeAgentModel(model),
	system: system ?? null,
	description: description ?? null,
	...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
	...(mcp_servers?.length ? { mcp_servers } : {}),
	...(tools?.length ? { tools } : {}),
	...(skills?.length ? { skills } : {}),
	...(subagents ? { subagents } : {}),
	...(requires_action_timeout_seconds === undefined ? {} : { requires_action_timeout_seconds }),
	...(git_identity === undefined ? {} : { git_identity }),
	...(default_model_spend_limit_micro_usd === undefined
		? {}
		: { default_model_spend_limit_micro_usd }),
	...(memory_stores?.length ? { memory_stores } : {}),
	...(turn_timeout_seconds === undefined ? {} : { turn_timeout_seconds }),
	...(stream_idle_timeout_seconds === undefined ? {} : { stream_idle_timeout_seconds }),
	...(max_identical_tool_calls === undefined ? {} : { max_identical_tool_calls }),
	...(max_tool_calls_per_turn === undefined ? {} : { max_tool_calls_per_turn }),
	...(handoff_tools?.length ? { handoff_tools } : {}),
})
