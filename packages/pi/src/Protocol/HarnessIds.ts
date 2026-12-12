export const HARNESS_IDS = ["pi"] as const
export type AgentHarness = (typeof HARNESS_IDS)[number]

export const ACTIVE_HARNESS_IDS = ["pi"] as const
export type ActiveAgentHarness = (typeof ACTIVE_HARNESS_IDS)[number]

export const PARKED_HARNESS_IDS = [] as const
export type ParkedAgentHarness = never

export const isAgentHarness = (value: string): value is AgentHarness => value === "pi"

export const isActiveAgentHarness = (value: string): value is ActiveAgentHarness => value === "pi"

export const isParkedAgentHarness = (_value: string): _value is ParkedAgentHarness => false
