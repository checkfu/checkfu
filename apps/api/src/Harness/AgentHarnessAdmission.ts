import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { ResolvedModelSpecifier } from "@checkfu/pi-providers/catalog"

export const supportsHarnessModel = (
	harness: AgentHarness,
	model: ResolvedModelSpecifier | null,
): boolean =>
	harness === "pi" ||
	(harness === "custom" && model?.provider === "custom") ||
	(harness === "opencode" && model?.provider === "anthropic") ||
	(harness === "deepseek" && model?.provider === "deepseek")

export const supportsDeclaredTools = (harness: AgentHarness): boolean => harness === "pi"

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
	return modelId === "deepseek-flash" || modelId === "deepseek-v4-pro"
		? { provider: "deepseek", modelId, cataloged: true }
		: null
}
