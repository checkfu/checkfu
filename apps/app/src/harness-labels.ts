import type { AgentHarness } from "@checkfu/sdk/Schemas"

export const harnessLabels = {
	pi: "Pi",
	opencode: "OpenCode",
	deepseek: "DeepSeek",
	codex: "Codex",
	"claude-code": "Claude Code",
	custom: "Custom",
} satisfies Record<AgentHarness, string>
