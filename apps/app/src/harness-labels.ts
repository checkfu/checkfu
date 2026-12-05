import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import type { AgentEffort, AgentHarness } from "@checkfu/sdk/Schemas"

export const harnessLabels = {
	pi: "Pi",
	opencode: "OpenCode",
	deepseek: "DeepSeek",
	codex: "Codex",
	"claude-code": "Claude Code",
	antigravity: "Antigravity",
	"grok-build": "Grok Build",
	custom: "Custom",
} satisfies Record<AgentHarness, string>

export const harnessLabel = (harness: string) =>
	isAgentHarness(harness) ? harnessLabels[harness] : harness

export const agentEffortLabels = {
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Maximum",
} satisfies Record<AgentEffort, string>
