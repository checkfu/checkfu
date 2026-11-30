import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { ResolvedModelSpecifier } from "@checkfu/pi-providers/catalog"

const deepSeekOpenRouterId = "deepseek/deepseek-v4.1-flash"
const deepSeekOpenRouterSpecifier = `openrouter/${deepSeekOpenRouterId}` as const

const isOpenRouterDeepSeek = (model: ResolvedModelSpecifier | null): boolean =>
	model?.provider === "openrouter" && model.modelId === deepSeekOpenRouterId && model.cataloged

export const supportsHarnessModel = (
	harness: AgentHarness,
	model: ResolvedModelSpecifier | null,
): boolean =>
	harness === "pi" ||
	(harness === "custom" && model?.provider === "custom") ||
	((harness === "opencode" || harness === "claude-code") && model?.provider === "anthropic") ||
	(harness === "codex" && model?.provider === "openai") ||
	(harness === "deepseek" && (model?.provider === "deepseek" || isOpenRouterDeepSeek(model)))

const directDeepSeekModels = ["deepseek-flash", "deepseek-v4-pro"] as const

export const DEEPSEEK_HARNESS_MODELS = [
	...directDeepSeekModels,
	deepSeekOpenRouterSpecifier,
] as const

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
	if (id === deepSeekOpenRouterSpecifier && isOpenRouterDeepSeek(catalog)) {
		return catalog
	}
	const modelId = id.startsWith("deepseek/") ? id.slice("deepseek/".length) : id
	return directDeepSeekModels.some((supported) => supported === modelId)
		? { provider: "deepseek", modelId, cataloged: true }
		: null
}
