import { MAX_TOOL_RESULT_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import type { HarnessParkedCall, HarnessTurnRequest } from "./TurnContract.ts"
import type {
	WorkspaceTool,
	WorkspaceToolCall,
	WorkspaceToolResult,
} from "../Workspace/WorkspaceTools.ts"

export type HarnessToolOutcome =
	| {
			readonly kind: "result"
			readonly result: WorkspaceToolResult
			readonly truncated?: true
	  }
	| { readonly kind: "paused"; readonly action: HarnessParkedCall }

export const modelToolText = (result: WorkspaceToolResult, truncated?: true): string => {
	const text = result.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
	if (truncated !== true) {
		return text
	}
	const notice = "\n[Tool result truncated.]"
	const limit = Math.max(MAX_TOOL_RESULT_TEXT_LENGTH, text.length)
	return truncateText(text, limit - notice.length) + notice
}

export interface HarnessToolHost {
	readonly list: (
		request: HarnessTurnRequest,
		signal?: AbortSignal,
	) => Promise<ReadonlyArray<WorkspaceTool>>
	readonly call: (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
	) => Promise<HarnessToolOutcome>
}
