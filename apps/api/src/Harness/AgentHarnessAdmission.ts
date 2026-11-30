import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { ResolvedModelSpecifier } from "@checkfu/pi-providers/catalog"

export const supportsHarnessModel = (
	harness: AgentHarness,
	model: ResolvedModelSpecifier | null,
): boolean =>
	harness === "pi" ||
	(harness === "custom" && model?.provider === "custom") ||
	((harness === "opencode" || harness === "claude-code") && model?.provider === "anthropic") ||
	(harness === "codex" && model?.provider === "openai") ||
	(harness === "deepseek" && model?.provider === "deepseek")

export const DEEPSEEK_HARNESS_MODELS = ["deepseek-flash", "deepseek-v4-pro"] as const

export const resolveHarnessModel = (
	harness: AgentHarness,
	id: string,
	catalog: ResolvedModelSpecifier | null,
): ResolvedModelSpecifier | null => {
	if (harness === "custom") {
		return id.trim().length === 0 ? null : { provider: "custom", modelId: id, cataloged: false }
	}
	if (harness !== "deepseek") {
		return catalog
	}
	const modelId = id.startsWith("deepseek/") ? id.slice("deepseek/".length) : id
	return DEEPSEEK_HARNESS_MODELS.some((supported) => supported === modelId)
		? { provider: "deepseek", modelId, cataloged: true }
		: null
}
