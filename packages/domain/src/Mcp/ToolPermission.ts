import type { McpToolset } from "@checkfu/sdk/Schemas"

export type EvaluatedToolPermission = "allow" | "ask" | "read_only" | "review" | null

export const configuredToolPermission = (
	toolset: Pick<McpToolset, "configs" | "default_config"> | undefined,
	name: string,
	method?: string,
): EvaluatedToolPermission => {
	const named = toolset?.configs?.find((config) => config.name === name)
	const defaults = toolset?.default_config
	if ((named?.enabled ?? defaults?.enabled) === false) {
		return null
	}
	const policy = named?.permission_policy?.type ?? defaults?.permission_policy?.type
	if (policy === "review") {
		return "review"
	}
	if (policy === "allow_read_only") {
		return method === undefined
			? "read_only"
			: method === "get" || method === "head"
				? "allow"
				: "ask"
	}
	return policy === "always_allow" ? "allow" : "ask"
}

export const resolveReviewedPermission = (
	permission: EvaluatedToolPermission,
	reviewDecision?: "approve" | "deny" | "escalate" | null,
): "allow" | "ask" | "deny" | null => {
	if (permission === null) {
		return null
	}
	if (permission === "allow") {
		return "allow"
	}
	if (permission === "review") {
		if (reviewDecision === "approve") {
			return "allow"
		}
		if (reviewDecision === "deny") {
			return "deny"
		}
		// Fail closed to human approval when no reviewer approves.
		return "ask"
	}
	return "ask"
}
