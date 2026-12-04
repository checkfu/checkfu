import { MAX_TOOL_RESULT_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import type * as Schema from "effect/Schema"
import type { HarnessParkedCall, HarnessTurnRequest } from "./TurnContract.ts"
import type {
	WorkspaceTool,
	WorkspaceToolCall,
	WorkspaceToolResult,
} from "../Workspace/WorkspaceTools.ts"

export type HarnessToolDeclaration = WorkspaceTool & {
	readonly outputSchema?: Schema.JsonObject
	readonly structuredOutputOptional?: true
}
export type HarnessToolResult = WorkspaceToolResult & { readonly structuredOutput?: Schema.Json }

export type HarnessToolOutcome =
	| {
			readonly kind: "result"
			readonly result: HarnessToolResult
			readonly truncated?: true
	  }
	| { readonly kind: "paused"; readonly action: HarnessParkedCall }

export type HarnessToolImage = Extract<WorkspaceToolResult["content"][number], { type: "image" }>

// Keep the aggregate native tool images within the private relay request budget.
export const MAX_HARNESS_TOOL_IMAGE_CHARS = 128 * 1024

export const boundedToolImages = (content: WorkspaceToolResult["content"], room: number) => {
	const retained: Array<HarnessToolImage> = []
	for (const part of content) {
		if (part.type === "image" && part.data.length + 128 <= room) {
			retained.push(part)
			room -= part.data.length + 128
		}
	}
	return { retained, room }
}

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
	) => Promise<ReadonlyArray<HarnessToolDeclaration>>
	readonly call: (
		request: HarnessTurnRequest,
		call: WorkspaceToolCall,
		signal: AbortSignal,
		visibility?: "private",
	) => Promise<HarnessToolOutcome>
}

export const withRepliesOnly = (tools: HarnessToolHost): HarnessToolHost => ({
	list: (request, signal) =>
		request.repliesOnly === true ? Promise.resolve([]) : tools.list(request, signal),
	call: (request, call, signal, visibility) =>
		request.repliesOnly === true
			? Promise.resolve({
					kind: "result",
					result: {
						isError: true,
						content: [
							{ type: "text", text: "Checkfu tools are disabled for replies-only Agents." },
						],
					},
				})
			: tools.call(request, call, signal, visibility),
})
