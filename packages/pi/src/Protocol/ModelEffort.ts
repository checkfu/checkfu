import * as Schema from "effect/Schema"

export const AgentEffort = Schema.Literals(["low", "medium", "high", "xhigh", "max"])
export type AgentEffort = typeof AgentEffort.Type
