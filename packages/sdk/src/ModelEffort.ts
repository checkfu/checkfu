import * as Schema from "effect/Schema"

export const AGENT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const
export const AgentEffort = Schema.Literals(AGENT_EFFORTS)
export type AgentEffort = typeof AgentEffort.Type
