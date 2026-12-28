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

// A missing call may still be on an older page. Only discard drafts with a recorded resolution.
export const unresolvedAnswers = <A>(answers: Readonly<Record<string, A>>, fold: ToolCalls) =>
	Object.fromEntries(
		Object.entries(answers).filter(([id]) => {
			const call = fold.calls.get(id) ?? fold.early.get(id)
			return !call?.cancelled && call?.answer === undefined && call?.outcome === undefined
		}),
	)
