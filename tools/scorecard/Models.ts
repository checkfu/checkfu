export const models = {
	pi: { cheap: "gpt-4o-mini", best: "gpt-5.4" },
	codex: { cheap: "gpt-5.4", best: "gpt-5.4" },
	"claude-code": { cheap: "anthropic/claude-sonnet-4-6", best: "anthropic/claude-sonnet-5-5" },
	opencode: { cheap: "anthropic/claude-sonnet-5-5", best: "anthropic/claude-sonnet-5-5" },
	deepseek: { cheap: "deepseek-flash", best: "deepseek-flash" },
	antigravity: {
		cheap: "openrouter/deepseek/deepseek-v4.1-flash",
		best: "openrouter/anthropic/claude-sonnet-5.5",
	},
	"grok-build": {
		cheap: "openrouter/deepseek/deepseek-v4.1-flash",
		best: "openrouter/anthropic/claude-sonnet-5.5",
	},
} satisfies Record<string, { readonly cheap: string; readonly best: string }>
