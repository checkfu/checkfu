import type { WorkspaceToolResult } from "./WorkspaceTools.ts"

/** The text a workspace tool answers. */
export const answered = (text: string): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError: false,
})

/** The text of a workspace tool call that failed. */
export const failed = (text: string): WorkspaceToolResult => ({
	content: [{ type: "text", text }],
	isError: true,
})
