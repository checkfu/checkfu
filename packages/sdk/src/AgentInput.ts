import type { CreateAgentBody } from "./Api.ts"
import type { AgentHarness, AgentModelWithCredential } from "./Schemas.ts"

export const AGENT_HARNESSES = ["pi"] as const
export const DEFAULT_AGENT_HARNESS = AGENT_HARNESSES[0]
export const SESSION_AUTOMATION_MCP_SERVER = {
	name: "checkfu_followups",
	url: "https://session-automations.checkfu.invalid/mcp",
} as const

export const isAgentHarness = (value: string): value is AgentHarness =>
	AGENT_HARNESSES.some((harness) => harness === value)

export const normalizeAgentModel = (
	input: string | AgentModelWithCredential,
): AgentModelWithCredential => (typeof input === "string" ? { id: input } : input)

export const normalizeAgentCreateBody = ({
	name,
	harness,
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
	handoff_tools,
}: CreateAgentBody) => ({
	name,
	...(harness === undefined ? {} : { harness }),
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
	...(handoff_tools?.length ? { handoff_tools } : {}),
})
