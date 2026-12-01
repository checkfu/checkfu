import type { AgentHarness, AgentTool } from "@checkfu/sdk/Schemas"
import { findProvider } from "@checkfu/pi-providers/catalog"
import type { ProviderSpec, ResolvedModelSpecifier } from "@checkfu/pi-providers/catalog"
import { resolveCatalogModel } from "../Pi/PiCatalog.ts"

export const CUSTOM_MANAGED_MODEL_PREFIX = "checkfu/"
export const CUSTOM_MANAGED_MODEL_TOOL_NAME = "checkfu_generate_text"

export const declaresManagedModelTool = (tools: ReadonlyArray<AgentTool>): boolean =>
	tools.some((tool) => tool.type === "custom" && tool.name === CUSTOM_MANAGED_MODEL_TOOL_NAME)

export const managedModelToolConflict = (
	harness: AgentHarness,
	model: string,
	tools: ReadonlyArray<AgentTool>,
): string | null =>
	harness === "custom" &&
	model.startsWith(CUSTOM_MANAGED_MODEL_PREFIX) &&
	declaresManagedModelTool(tools)
		? `The custom tool "${CUSTOM_MANAGED_MODEL_TOOL_NAME}" is reserved when using a Checkfu-managed model.`
		: null

export const resolveCustomManagedModel = (id: string) => {
	if (!id.startsWith(CUSTOM_MANAGED_MODEL_PREFIX)) {
		return null
	}
	const specifier = id.slice(CUSTOM_MANAGED_MODEL_PREFIX.length)
	const model = resolveCatalogModel(specifier)
	if (
		model === null ||
		!model.cataloged ||
		(model.provider !== "openai" && model.provider !== "anthropic") ||
		!specifier.startsWith(model.provider + "/")
	) {
		return null
	}
	return { provider: model.provider, id: model.modelId }
}

// The runtime identifies externally managed BYOH models as "custom". A
// Checkfu-managed BYOH model uses the provider of the nested model instead.
export const harnessModelProvider = (harness: AgentHarness, provider: string, modelId: string) =>
	harness === "custom" ? resolveCustomManagedModel(modelId)?.provider : provider

const deepSeekOpenRouterId = "deepseek/deepseek-v4.1-flash"
const deepSeekOpenRouterSpecifier = `openrouter/${deepSeekOpenRouterId}` as const

const isOpenRouterDeepSeek = (model: ResolvedModelSpecifier | null): boolean =>
	model?.provider === "openrouter" && model.modelId === deepSeekOpenRouterId && model.cataloged

export const supportsHarnessModel = (
	harness: AgentHarness,
	model: ResolvedModelSpecifier | null,
	customProviders?: ReadonlyArray<ProviderSpec>,
): boolean =>
	harness === "pi" ||
	(harness === "custom" && model?.provider === "custom") ||
	((harness === "opencode" || harness === "claude-code") && model?.provider === "anthropic") ||
	(harness === "codex" && model?.provider === "openai") ||
	((harness === "antigravity" || harness === "grok-build") &&
		model !== null &&
		findProvider(model.provider, customProviders)?.formats.includes("openai-completions") ===
			true) ||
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
		if (id.startsWith(CUSTOM_MANAGED_MODEL_PREFIX) && resolveCustomManagedModel(id) === null) {
			return null
		}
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
