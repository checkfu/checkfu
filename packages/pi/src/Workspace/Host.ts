import type { ToolResultFile } from "./ToolResultFiles.ts"
import type { WorkspaceTool, WorkspaceToolCall, WorkspaceToolResult } from "./Tools.ts"

export interface HarnessWorkspace {
	readonly declarations: () => Promise<ReadonlyArray<WorkspaceTool>>
	readonly enter: (turn: number) => Promise<boolean>
	readonly call: (
		turn: number,
		call: WorkspaceToolCall,
		taskId: number,
		signal?: AbortSignal,
	) => Promise<WorkspaceToolResult>
	readonly saveToolResultFiles: (
		turn: number,
		files: ReadonlyArray<ToolResultFile>,
		taskId: number,
		signal?: AbortSignal,
	) => Promise<boolean>
}
