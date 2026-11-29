import type { PiParkedCall, PiTurnRequest } from "../Pi/PiTurn.ts"
import type {
	WorkspaceTool,
	WorkspaceToolCall,
	WorkspaceToolResult,
} from "../Workspace/WorkspaceTools.ts"

export type HarnessToolOutcome =
	| {
			readonly kind: "result"
			readonly result: WorkspaceToolResult
			readonly managed: boolean
			readonly taskId?: number
	  }
	| { readonly kind: "paused"; readonly action: PiParkedCall }

export interface HarnessToolHost {
	readonly list: (
		request: PiTurnRequest,
		signal?: AbortSignal,
	) => Promise<ReadonlyArray<WorkspaceTool>>
	readonly call: (
		request: PiTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
	) => Promise<HarnessToolOutcome>
}
