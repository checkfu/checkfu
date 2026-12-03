import type { McpToolset } from "@checkfu/sdk/Schemas"

export const configuredToolPermission = (
	toolset: Pick<McpToolset, "configs" | "default_config"> | undefined,
	name: string,
): "allow" | "ask" | null => {
	const named = toolset?.configs?.find((config) => config.name === name)
	const defaults = toolset?.default_config
	if ((named?.enabled ?? defaults?.enabled) === false) {
		return null
	}
	const policy = named?.permission_policy?.type ?? defaults?.permission_policy?.type
	return policy === "always_allow" ? "allow" : "ask"
}
