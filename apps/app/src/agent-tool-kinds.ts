import type { AgentToolInput } from "@checkfu/sdk/Api"

// Kept apart from agent-draft.ts so pages that only read agents stay small.
const EDITED_TOOL_TYPES = ["mcp_toolset", "custom", "openapi_toolset", "agent_toolset"] as const

/** A tool kind the agent form has no editor for. It is kept exactly as saved. */
export type OtherTool = Exclude<
	AgentToolInput,
	{ readonly type: (typeof EDITED_TOOL_TYPES)[number] }
>

export const isOtherTool = (tool: { readonly type: string }): tool is OtherTool =>
	!(EDITED_TOOL_TYPES as ReadonlyArray<string>).includes(tool.type)
