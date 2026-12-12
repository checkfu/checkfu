import { BUILTIN_TOOL_SERVER } from "./BuiltinTools.ts"

/** The tool that runs the model's code against the session's browser. */
export const BROWSER_TOOL = "browser"
/** The tool that pauses the turn while a person uses the browser themselves. */
export const BROWSER_HANDOFF_TOOL = "request_browser_handoff"

export const BROWSER_TOOL_NAMES = [BROWSER_TOOL, BROWSER_HANDOFF_TOOL] as const
export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number]

const isBrowserToolName = (name: string): name is BrowserToolName =>
	(BROWSER_TOOL_NAMES as ReadonlyArray<string>).includes(name)

interface BrowserPermissionConfig {
	readonly enabled?: boolean
	readonly permission_policy?: { readonly type: string }
}

/** The part of a declared `browser_toolset` that decides which tools exist and which ask first. */
export interface BrowserToolsetConfig {
	readonly type: "browser_toolset"
	readonly default_config?: BrowserPermissionConfig
	readonly configs?: ReadonlyArray<BrowserPermissionConfig & { readonly name: string }>
}

export const browserToolsetOf = (
	tools: ReadonlyArray<{ readonly type: string }>,
): BrowserToolsetConfig | undefined =>
	tools.find((tool): tool is BrowserToolsetConfig => tool.type === "browser_toolset")

/**
 * `null` when the tool is off. A handoff always asks: the question is the handoff, and the
 * person's approval is how they say they are done.
 */
export const browserPermission = (
	toolset: BrowserToolsetConfig | undefined,
	name: string,
): "allow" | "ask" | null => {
	if (toolset === undefined || !isBrowserToolName(name)) {
		return null
	}
	const named = toolset.configs?.find((config) => config.name === name)
	if ((named?.enabled ?? toolset.default_config?.enabled) === false) {
		return null
	}
	if (name === BROWSER_HANDOFF_TOOL) {
		return "ask"
	}
	const policy = named?.permission_policy ?? toolset.default_config?.permission_policy
	return policy?.type === "always_ask" ? "ask" : "allow"
}

export const enabledBrowserTools = (
	toolset: BrowserToolsetConfig | undefined,
): ReadonlyArray<BrowserToolName> =>
	BROWSER_TOOL_NAMES.filter((name) => browserPermission(toolset, name) !== null)

export const browserToolOf = (
	toolset: BrowserToolsetConfig | undefined,
	name: string,
): { readonly server: string; readonly tool: string; readonly permission: "ask" } | undefined =>
	browserPermission(toolset, name) === "ask"
		? { server: BUILTIN_TOOL_SERVER, tool: name, permission: "ask" }
		: undefined
