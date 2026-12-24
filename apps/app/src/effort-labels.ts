import type { AgentEffort } from "@checkfu/sdk/Schemas"

export const agentEffortLabels = {
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Maximum",
} satisfies Record<AgentEffort, string>
