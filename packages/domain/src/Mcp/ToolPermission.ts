import { connectorRules } from "@checkfu/pi/session-protocol"
import type { McpToolset, OpenApiEffect } from "@checkfu/sdk/Schemas"

export const configuredToolPermission = (
	toolset: Pick<McpToolset, "configs" | "default_config"> | undefined,
	name: string,
	method?: string,
	effect?: OpenApiEffect,
): "allow" | "ask" | "read_only" | null => {
	const { exact: named, rule } = connectorRules(toolset?.configs, name)
	const defaults = toolset?.default_config
	if ((named?.enabled ?? defaults?.enabled) === false) {
		return null
	}
	const policy = rule?.permission_policy?.type ?? defaults?.permission_policy?.type
	if (policy === "allow_read_only") {
		return method === undefined
			? "read_only"
			: (method === "get" || method === "head") && (effect ?? "read") === "read"
				? "allow"
				: "ask"
	}
	if (policy === undefined && method !== undefined) {
		return effect === "read" ? "allow" : "ask"
	}
	return policy === "always_allow" ? "allow" : "ask"
}
