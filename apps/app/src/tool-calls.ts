import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { emptySessionFold, foldSessionEvents, outstandingCalls } from "@checkfu/sdk/SessionFold"
import type { SessionFold } from "@checkfu/sdk/SessionFold"

export { TOOL_REJECTIONS } from "@checkfu/sdk/SessionFold"
export type { ToolCall, ToolCallStatus } from "@checkfu/sdk/SessionFold"

export type ToolCalls = SessionFold

export const toolCallsOf = (events: ReadonlyArray<JsonSessionEvent>): ToolCalls =>
	foldSessionEvents(emptySessionFold(), events)

export interface SessionCalls {
	readonly fold: ToolCalls
	readonly waiting: ReadonlySet<string>
	readonly unseen: ReadonlyArray<string>
}

export const sessionCallsOf = (events: ReadonlyArray<JsonSessionEvent>): SessionCalls => {
	const fold = toolCallsOf(events)
	const waiting = outstandingCalls(fold)
	return { fold, waiting, unseen: [...waiting].filter((id) => !fold.calls.has(id)) }
}
